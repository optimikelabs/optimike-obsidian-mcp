import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const app = ["/app", "/usr/src/app"].find(root => existsSync(join(root, "dist", "index.js")));
if (!app) throw new Error("MCP server image layout unavailable");
const fromImage = createRequire(join(app, "package.json"));
const { Client } = fromImage("@modelcontextprotocol/client");
const { StdioClientTransport } = fromImage("@modelcontextprotocol/client/stdio");

const requests = JSON.parse(await readFile("/input/requests.json", "utf8"));
const results = {};
const readOnly = new Set(["obsidian_read_note", "obsidian_note_links", "bases_query", "operon_query_tasks"]);
if (!requests.every(({ tool }) => readOnly.has(tool))) throw new Error("Unexpected tool");

for (const profile of ["operational", "tasks"]) {
  const batch = requests.filter(({ tool }) => (tool === "operon_query_tasks") === (profile === "tasks"));
  if (!batch.length) continue;
  const privateState = "/tmp/" + profile;
  await mkdir(privateState);
  const client = new Client({ name: "snapshot-parity", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(app, "dist", "index.js")], cwd: privateState, stderr: "ignore",
    env: {
      PATH: process.env.PATH, HOME: privateState, LOGS_DIR: privateState,
      NODE_ENV: "production", MCP_LOG_LEVEL: "error", MCP_TRANSPORT_TYPE: "stdio",
      MCP_TOOL_PROFILE: profile, MCP_WRITE_MODE: "readonly", MCP_VAULT_INSTRUCTIONS: "off",
      OBSIDIAN_RUNTIME_MODE: "headless-guarded", OBSIDIAN_ENABLE_CACHE: "true",
      OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_VAULT: "/input/vault",
      OBSIDIAN_SHARED_CACHE_DB_PATH: privateState + "/cache.sqlite",
      MCP_HEADLESS_GOVERNED_JOURNAL_PATH: privateState + "/operations.sqlite",
      OBSIDIAN_BASE_URL: "http://127.0.0.1:1", SEMANTIC_SEARCH_PREWARM: "false",
      TZ: "Europe/Paris", OPTIMIKE_VAULT_TIMEZONE: "Europe/Paris",
    },
  });
  try {
    await client.connect(transport);
    for (const { id, tool, args } of batch) {
      try {
        for (let attempt = 0; attempt < 20; attempt++) {
          const output = await client.callTool({ name: tool, arguments: args }, { timeout: 4000 });
          let data;
          try {
            data = output.structuredContent ?? JSON.parse(output.content[0].text);
          } catch {
            results[id] = { error: "invalid-reply" };
            break;
          }
          results[id] = output.isError
            ? { refused: data?.error?.details?.reasonCode ?? data?.error?.code ?? "unclassified", code: data?.error?.code }
            : { data };
          if (!output.isError || data?.error?.details?.retryable !== true) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      } catch {
        results[id] = { error: "transport-error" };
      }
    }
  } catch {
    for (const { id } of batch) results[id] ??= { error: "transport-error" };
  } finally {
    await client.close().catch(() => {});
  }
}
async function readMetric(path) {
  return (await readFile("/sys/fs/cgroup/" + path, "utf8").catch(() => "")).trim();
}
const peak = await readMetric("memory.peak");
const cpu = await readMetric("cpu.stat");
process.stdout.write(JSON.stringify({ results, resources: {
  memoryPeakBytes: peak && Number(peak),
  cpuSeconds: Number(/^usage_usec (\d+)$/mu.exec(cpu)?.[1]) / 1_000_000,
} }));
