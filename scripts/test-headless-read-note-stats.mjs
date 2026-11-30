import assert from "node:assert/strict";
import { mkdtemp, mkdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { isolatedStateEnv } from "./test-support/isolated-state.mjs";

const vault = await mkdtemp(path.join(tmpdir(), "optimike-note-read-stats-"));
const fdm = path.join(vault, ".obsidian", "plugins", "frontmatter-date-manager");
const settings = path.join(fdm, "data.json");
const aFile = path.join(vault, "A.md");
const bFile = path.join(vault, "B.md");
const cFile = path.join(vault, "C.md");
const client = new Client({ name: "note-read-stats", version: "1" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
  env: {
    ...isolatedStateEnv(),
    SystemRoot: process.env.SystemRoot ?? "",
    OBSIDIAN_RUNTIME_MODE: "headless-readonly",
    OBSIDIAN_VAULT: vault,
    OBSIDIAN_CACHE_SOURCE: "filesystem",
    OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(vault, ".obsidian", "cache.sqlite"),
    OBSIDIAN_ENABLE_CACHE: "true",
    MCP_WRITE_MODE: "readonly",
    OBSIDIAN_API_KEY: "",
    OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
    SEMANTIC_SEARCH_PREWARM: "false",
    MCP_TRANSPORT_TYPE: "stdio",
    MCP_TOOL_PROFILE: "standard",
    MCP_LOG_LEVEL: "error",
    TZ: "Europe/Paris",
    OPTIMIKE_VAULT_TIMEZONE: "Europe/Paris",
  },
});

async function read(filePath, options = { format: "json" }) {
  const result = await client.callTool({ name: "obsidian_read_note", arguments: { filePath, ...options } });
  assert.equal(result.isError, false, result.content[0].text);
  return JSON.parse(result.content[0].text);
}

try {
  await mkdir(fdm, { recursive: true });
  await writeFile(path.join(vault, ".obsidian", "community-plugins.json"), '["frontmatter-date-manager"]');
  await writeFile(settings, JSON.stringify({
    enableAutoUpdate: true, enableCreateTime: true, headerCreated: "création", headerUpdated: "modification",
    dateFormat: "yyyy-MM-dd'T'HH:mm", filterRules: "",
  }));
  // Keep the old stored modification property after a simulated edit without FDM.
  await writeFile(aFile, "---\ncréation: 2023-01-02T03:04\nmodification: 2023-01-02T03:04\ntags: [x]\n---\nbody gammaword\n");
  const mtimeA = new Date("2026-11-29T18:30:00.000Z");
  await utimes(aFile, mtimeA, mtimeA);
  const original = path.join(vault, "B0.md");
  await writeFile(original, "body deltaword\n");
  const birthB = (await stat(original)).birthtime.getTime();
  await rename(original, bFile);
  const mtimeB = new Date("2025-05-05T05:05:05.000Z");
  await utimes(bFile, mtimeB, mtimeB);
  await writeFile(cFile, "---\ntags: [projet]\ntags: [autre]\n---\nbody #inline\n");

  // Fresh files can have exactly identical birthtime and inode change time.
  const candidates = Array.from({ length: 16 }, (_, index) => "Birth-" + index + ".md");
  for (const file of candidates) await writeFile(path.join(vault, file), "one write\n");
  const births = await Promise.all(candidates.map(async (file) => {
    const disk = await stat(path.join(vault, file), { bigint: true });
    return { file, disk };
  }));
  const equal = births.find(({ disk }) => disk.birthtimeNs === disk.ctimeNs);
  const sample = equal ?? births[0];

  await client.connect(transport);
  const a = await read("A.md");
  assert.equal(a.content.frontmatter.modification, "2023-01-02T03:04");
  assert.equal(a.content.stat.mtime, mtimeA.getTime());
  assert.equal(a.stats.createdTime, "03:04:00 AM | 01-02-2023");
  assert.equal(a.stats.modifiedTime, "07:30:00 PM | 11-29-2026");
  assert.deepEqual(a.statProvenance.createdTime, {
    source: "frontmatter", reliability: "recorded", property: "création",
  });
  assert.deepEqual(a.statProvenance.modifiedTime, { source: "filesystem", reliability: "observed" });
  assert.equal(a.statProvenance.source, a.provenance.source);
  assert.deepEqual((await read("A.md", { includeStat: true })).stats, a.stats);

  const b = await read("B.md");
  assert.equal(b.content.stat.ctime, birthB);
  assert.equal(b.stats.createdTime, "N/A");
  assert.equal(b.stats.modifiedTime, "07:05:05 AM | 05-05-2025");
  assert.deepEqual(b.statProvenance.ctime, { source: "filesystem-reported-birthtime", reliability: "local-only" });
  assert.deepEqual(b.statProvenance.createdTime, { source: "unavailable", reason: "property_missing_or_invalid" });

  const fresh = await read(sample.file);
  assert.equal(fresh.content.stat.ctime, (await stat(path.join(vault, sample.file))).birthtime.getTime());
  assert.equal(fresh.statProvenance.ctime.reliability, "local-only");
  const c = await read("C.md");
  assert.deepEqual(c.content.frontmatter, {});
  assert.deepEqual(c.content.tags, ["inline"]);
  assert.equal(c.stats.createdTime, "N/A");

  await rename(settings, path.join(fdm, "data-off.json"));
  await delay(2_100);
  const withoutPolicy = await read("A.md");
  assert.equal(withoutPolicy.content.frontmatter["création"], "2023-01-02T03:04");
  assert.equal(withoutPolicy.stats.createdTime, "N/A");
  assert.deepEqual(withoutPolicy.statProvenance.createdTime, { source: "unavailable", reason: "policy_unavailable" });
  assert.equal(withoutPolicy.stats.modifiedTime, a.stats.modifiedTime);

  console.log("PASS headless note stats: stale modification, raw birthtime, missing creation and expired policy (equal timestamps: " + Boolean(equal) + ")");
} finally {
  await client.close();
  await rm(vault, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
