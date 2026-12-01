import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { config } from "../../config/index.js";
import { installMcpToolPublicErrorBoundary } from "../../mcp-server/toolErrorBoundary.js";
import type { ShadowVaultCache } from "./cache.js";
import { captureConfiguredHeadlessSync } from "../upstreamSyncEvidence.js";
import { compareShadow, isExplicitRefusal, object, parseToolResult, responseShape, shadowArgumentPaths } from "./compare.js";
import { shadowStartupOrderExitCode, shadowTools, unknownReplica, type ShadowJob, type ShadowRecord } from "./contract.js";

if (!Reflect.get(globalThis, Symbol.for("optimike.shadow.sqlite-guard")) || !process.send ||
    !process.permission || process.permission.has("fs.write") ||
    config.obsidianSharedCacheDbPath !== ":memory:" || !config.obsidianVaultPath) {
  process.exit(shadowStartupOrderExitCode);
}

type Measurement = Omit<ShadowRecord, "argumentsHash" | "at" | "tool">;
let cache: ShadowVaultCache | undefined;
const clients = new Map<string, Client>();

async function getClient(tool: string) {
  const key = tool.startsWith("operon_") ? "operon" : tool;
  const existing = clients.get(key);
  if (existing) return existing;
  const reader = new Client({ name: "mirror", version: "1" });
  const mirror = new McpServer({ name: "mirror-reader", version: "1" });
  const register = mirror.registerTool.bind(mirror) as (...args: any[]) => any;
  mirror.registerTool = ((name: string, descriptor: unknown, handler: unknown) =>
    shadowTools.has(name) ? register(name, descriptor, handler) : undefined) as typeof mirror.registerTool;
  installMcpToolPublicErrorBoundary(mirror);
  await registerTool(mirror, tool);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mirror.connect(serverTransport);
  await reader.connect(clientTransport);
  clients.set(key, reader);
  return reader;
}

async function registerTool(server: McpServer, tool: string) {
  switch (tool) {
    case "obsidian_read_note":
      return (await import("../../mcp-server/tools/obsidianReadNoteTool/index.js"))
        .registerObsidianReadNoteTool(server, undefined, undefined);
    case "obsidian_get_frontmatter":
      return (await import("../../mcp-server/tools/obsidianGetFrontmatterTool/registration.js"))
        .registerObsidianGetFrontmatterTool(server);
    case "obsidian_list_notes":
      return (await import("../../mcp-server/tools/obsidianListNotesTool/index.js"))
        .registerObsidianListNotesTool(server, undefined, undefined);
    case "obsidian_global_search":
      return (await import("../../mcp-server/tools/obsidianGlobalSearchTool/index.js"))
        .registerObsidianGlobalSearchTool(server, undefined, undefined);
    case "obsidian_note_links":
      return (await import("../../mcp-server/tools/obsidianNoteLinksTool/index.js"))
        .registerObsidianNoteLinksTool(server, undefined, cache);
    case "bases_query": {
      const { HeadlessBaseSelectionService } = await import("../headlessBaseSelectionService.js");
      return (await import("../../mcp-server/tools/basesQueryTool/index.js"))
        .registerBasesQueryTool(server, undefined, undefined, new HeadlessBaseSelectionService(config.obsidianVaultPath!));
    }
    default:
      return (await import("../../mcp-server/tools/operonTools/index.js")).registerOperonTools(server, cache, true);
  }
}

async function measure(job: ShadowJob): Promise<Measurement> {
  let replica = unknownReplica;
  const paths = shadowArgumentPaths(job.args);
  const inconclusive = (reason: ShadowRecord["reason"], category: "error" | "refusal" | "missing" = "refusal"): Measurement =>
    ({ categories: [category], comparable: false, reason, paths, replica });
  const live = parseToolResult(job.live);
  if (live.error) return inconclusive("live-error", "error");
  if (job.tool === "operon_find_tasks") return inconclusive("unavailable");
  if (job.tool.startsWith("operon_") && job.args.cursor) return inconclusive("cursor");
  const before = await captureConfiguredHeadlessSync();
  if (before?.running || (process.env.MCP_SHADOW_SEPARATE_REPLICA === "1" && before?.().upstreamSync !== "current"))
    return inconclusive("sync");

  try {
    const links = job.tool === "obsidian_note_links";
    const operon = job.tool.startsWith("operon_");
    const usesCache = links || operon;
    if (usesCache) cache ??= new (await import("./cache.js")).ShadowVaultCache();
    if (links) {
      await cache!.refreshCache(true);
      if (!cache!.getRefreshEvidence().ready) return inconclusive("incomplete");
    }
    const client = await getClient(job.tool);
    const args = { ...job.args,
      ...(job.tool === "obsidian_global_search" && { freshRead: true }),
      ...(operon && { forceRefresh: true }),
    };
    const disk = parseToolResult(await client.callTool({ name: job.tool, arguments: args }));
    const after = await captureConfiguredHeadlessSync();
    const sync = after?.();
    replica = {
      lastRefreshAt: usesCache ? cache!.getRefreshEvidence().lastRefreshAt : null,
      upstreamSync: sync?.upstreamSync ?? "unknown",
      lagMsUpperBound: sync?.lagSecondsUpperBound == null ? null : sync.lagSecondsUpperBound * 1000,
    };
    if (after?.running || before?.receiptFingerprint !== after?.receiptFingerprint ||
        (process.env.MCP_SHADOW_SEPARATE_REPLICA === "1" && sync?.upstreamSync !== "current")) return inconclusive("sync");
    if (disk.error) {
      if (isExplicitRefusal(disk.data)) return inconclusive("unavailable");
      return inconclusive("headless-error", object(disk.data.error).code === "NOT_FOUND" ? "missing" : "error");
    }
    const liveShape = responseShape(job.tool, live.data);
    const diskShape = responseShape(job.tool, disk.data);
    if (!liveShape || !diskShape) return inconclusive("incomplete");
    if (job.tool === "obsidian_global_search" && Object.hasOwn(disk.data, "hybridSearch") &&
        object(disk.data.hybridSearch).semanticStatus !== "ready") return inconclusive("hybrid");
    return { ...compareShadow(job.tool, live.data, disk.data, job.args), shapes: [liveShape, diskShape], replica };
  } catch { return inconclusive("headless-error", "error"); }
}

let active = false;
process.on("message", async (message: { id: string; job: ShadowJob }) => {
  if (active || !message?.job || !shadowTools.has(message.job.tool)) return;
  active = true;
  try {
    const measurement = await measure(message.job);
    const usage = process.resourceUsage();
    process.send?.({ id: message.id, measurement, resources: {
      cpuMs: (usage.userCPUTime + usage.systemCPUTime) / 1000, maxRssKiB: usage.maxRSS,
    } });
  } catch { process.exit(1); }
  finally { active = false; }
});
process.on("disconnect", () => process.exit());
