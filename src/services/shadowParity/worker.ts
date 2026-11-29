import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { registerObsidianReadNoteTool } from "../../mcp-server/tools/obsidianReadNoteTool/index.js";
import { registerObsidianGetFrontmatterTool } from "../../mcp-server/tools/obsidianGetFrontmatterTool/registration.js";
import { registerObsidianNoteLinksTool } from "../../mcp-server/tools/obsidianNoteLinksTool/index.js";
import { registerObsidianListNotesTool } from "../../mcp-server/tools/obsidianListNotesTool/index.js";
import { registerObsidianGlobalSearchTool } from "../../mcp-server/tools/obsidianGlobalSearchTool/index.js";
import { registerBasesQueryTool } from "../../mcp-server/tools/basesQueryTool/index.js";
import { installMcpToolPublicErrorBoundary } from "../../mcp-server/toolErrorBoundary.js";
import { VaultCacheService } from "../obsidianRestAPI/vaultCache/index.js";
import { LocalBasesService } from "../localBasesService.js";
import { filesystemOperonService } from "../operon/filesystemService.js";
import { compareOperonTaskSortGroups, OperonQuerySchema, type OperonTask } from "../operon/contract.js";
import { readUpstreamSync } from "../upstreamSyncEvidence.js";
import { publicMcpToolErrorPayload } from "../../utils/internal/errorHandler.js";
import { McpError } from "../../types-global/errors.js";
import { compareShadow, isExplicitRefusal, object, parseToolResult, shadowArgumentPaths, taskIdentity } from "./compare.js";
import { shadowTools, unknownReplica, type ShadowJob, type ShadowRecord } from "./contract.js";

if (process.env.MCP_SHADOW_INTERNAL_WORKER !== "1" || !process.send ||
    !process.permission || process.permission.has("fs.write") ||
    process.env.OBSIDIAN_SHARED_CACHE_DB_PATH !== ":memory:") process.exit(1);

type Measurement = Omit<ShadowRecord, "argumentsHash" | "at" | "tool">;
const cache = new VaultCacheService();
const operon = filesystemOperonService(cache);
let client: Client | undefined;

async function connect() {
  const server = new McpServer({ name: "mirror-reader", version: "1" });
  installMcpToolPublicErrorBoundary(server);
  await registerObsidianReadNoteTool(server, undefined, cache);
  registerObsidianGetFrontmatterTool(server, undefined, cache);
  await registerObsidianNoteLinksTool(server, undefined, cache);
  await registerObsidianListNotesTool(server, undefined, cache);
  await registerObsidianGlobalSearchTool(server, undefined, cache);
  await registerBasesQueryTool(server, undefined, new LocalBasesService(cache));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const reader = new Client({ name: "mirror", version: "1" });
  await server.connect(serverTransport);
  await reader.connect(clientTransport);
  return reader;
}

function sortGroups<T>(rows: T[], same: (a: T, b: T) => boolean, key: (row: T) => string) {
  const groups = new Map<string, number>();
  let group = 0;
  for (let i = 0; i < rows.length; i++) {
    if (i && !same(rows[i - 1], rows[i])) group++;
    groups.set(key(rows[i]), group);
  }
  return groups;
}

function taskGroups(tasks: OperonTask[], compare: (a: OperonTask, b: OperonTask) => number) {
  return sortGroups(tasks, (a, b) => compare(a, b) === 0, taskIdentity);
}

async function measure(job: ShadowJob): Promise<Measurement> {
  let replica = unknownReplica;
  const paths = shadowArgumentPaths(job.args);
  const live = parseToolResult(job.live);
  if (live.error) return { categories: ["error"], reason: "live-error", paths, replica };
  // Opaque Desktop cursors cannot be replayed against a filesystem generation.
  if ((job.tool === "operon_query_saved_filter" || job.tool === "operon_find_tasks") && job.args.cursor) {
    return { categories: ["refusal"], reason: "cursor", paths, replica };
  }
  try {
    const last = cache.getRefreshEvidence().lastRefreshAt;
    if (!cache.isReady() || last === null || Date.now() - last >= 60_000) {
      await cache.refreshCache();
    }
    const sync = await readUpstreamSync();
    replica = {
      lastRefreshAt: cache.getRefreshEvidence().lastRefreshAt,
      upstreamSync: sync.upstreamSync,
      lagMsUpperBound: sync.lagSecondsUpperBound === null ? null : sync.lagSecondsUpperBound * 1000,
    };
    if (!cache.isReady()) return { categories: ["error"], reason: "headless-error", paths, replica };
    let data: Record<string, unknown>;
    let groups: Map<string, number> | undefined;
    if (job.tool === "operon_list_tasks") {
      const query = OperonQuerySchema.parse(job.args);
      const page = await operon.query(query);
      groups = taskGroups(page.tasks, compareOperonTaskSortGroups(query));
      data = page;
    } else if (job.tool === "operon_query_saved_filter") {
      data = await operon.querySavedFilter(job.args, (page, compare) => {
        groups = taskGroups(page, compare);
      });
    } else if (job.tool === "operon_find_tasks") {
      data = await operon.findTasks(job.args);
      const rows = object(data.result).rows;
      if (Array.isArray(rows)) {
        const groupKey = (entry: unknown) => {
          const { task, score } = object(entry);
          const { filePath, lineNumber } = object(object(task).locator);
          return JSON.stringify([score, filePath, lineNumber,
            job.args.scope === "recent" ? object(object(task).datetimes).modified : null]);
        };
        groups = sortGroups(rows, (a, b) => groupKey(a) === groupKey(b),
          entry => taskIdentity(object(entry).task));
      }
    } else {
      client ??= await connect();
      const result = parseToolResult(await client.callTool({ name: job.tool, arguments: job.args }));
      if (result.error) return headlessError(result.data, paths, replica);
      data = result.data;
    }
    return { ...compareShadow(job.tool, live.data, data, job.args, groups), replica };
  } catch (error) {
    if (error instanceof McpError && isExplicitRefusal({ error: { details: error.details } })) {
      return { categories: ["refusal"], paths, replica };
    }
    const data = publicMcpToolErrorPayload(error, {
      operation: "shadowRead", toolName: job.tool, params: undefined,
    });
    return headlessError(data, paths, replica);
  }
}

function headlessError(data: Record<string, unknown>, paths: string[], replica: Measurement["replica"]): Measurement {
  if (isExplicitRefusal(data)) return { categories: ["refusal"], paths, replica };
  if (object(data.error).code === "NOT_FOUND") return { categories: ["missing"], paths, replica };
  return { categories: ["error"], reason: "headless-error", paths, replica };
}

process.on("message", async (message: { id: string; job: ShadowJob }) => {
  if (!message?.job || !shadowTools.has(message.job.tool)) return;
  try { process.send?.({ id: message.id, record: { tool: message.job.tool, ...await measure(message.job) } }); }
  catch { process.exitCode = 1; process.disconnect(); }
});
process.on("disconnect", () => process.exit());
