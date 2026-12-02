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

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, false, result.content[0].text);
  return JSON.parse(result.content[0].text);
}

function read(filePath, options = { format: "json" }) {
  return call("obsidian_read_note", { filePath, ...options });
}

try {
  await mkdir(fdm, { recursive: true });
  await writeFile(path.join(vault, ".obsidian", "community-plugins.json"), '["frontmatter-date-manager"]');
  const fdmSettings = {
    enableAutoUpdate: false, enableCreateTime: true, headerCreated: "création", headerUpdated: "modification",
    dateFormat: "yyyy-MM-dd'T'HH:mm", filterRules: "", countUpdatesEnabled: true,
    postUpdateCommand: "unsupported-by-the-headless-writer",
  };
  await writeFile(settings, JSON.stringify(fdmSettings));
  const { readFilesystemDatePolicy } = await import("../dist/services/operations/filesystemDatePolicy.js");
  const previousTimezone = process.env.OPTIMIKE_VAULT_TIMEZONE;
  process.env.OPTIMIKE_VAULT_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const writePolicy = (fdm) => readFilesystemDatePolicy(async (file) => {
    if (file === ".obsidian/community-plugins.json") return '["frontmatter-date-manager"]';
    if (file === ".obsidian/plugins/frontmatter-date-manager/data.json") return JSON.stringify(fdm);
    return undefined;
  });
  try {
    const supported = { ...fdmSettings, enableAutoUpdate: true, countUpdatesEnabled: false, postUpdateCommand: "" };
    assert.equal((await writePolicy(supported)).fdm.headerCreated, "création");
    await assert.rejects(writePolicy({
      ...supported, countUpdatesEnabled: true, postUpdateCommand: fdmSettings.postUpdateCommand,
    }), (error) => error.details?.reasonCode === "headless_date_policy_unavailable");
  } finally {
    if (previousTimezone === undefined) delete process.env.OPTIMIKE_VAULT_TIMEZONE;
    else process.env.OPTIMIKE_VAULT_TIMEZONE = previousTimezone;
  }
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

  const dates = [
    ["Ancient.md", "1969-10-10T00:00", "implausible_creation_date"],
    ["Future.md", "2999-01-01T00:00", "implausible_creation_date"],
    ["Repeated.md", "2024-10-27T02:30", "ambiguous_local_time"],
    ["Skipped.md", "2024-03-31T02:30", "property_missing_or_invalid"],
  ];
  for (const [file, timestamp] of dates) {
    await writeFile(path.join(vault, file), "---\ncréation: " + timestamp + "\n---\n");
  }
  await writeFile(path.join(vault, "Seconds.md"), "---\ncréation: 2023-01-02T03:04:45\n---\n");
  await writeFile(path.join(vault, "Spaced fence.md"), "---\na: 1 #ignored\n---   \nbody #visible\n");
  await writeFile(path.join(vault, "Nameless.md"), "---\n: v\na: 2\n---\n");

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
    source: "frontmatter", reliability: "recorded", property: "création", precision: "minute",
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

  for (const [file, , reason] of dates) {
    const result = await read(file);
    assert.equal(result.stats.createdTime, "N/A");
    assert.deepEqual(result.statProvenance.createdTime, { source: "unavailable", reason });
  }
  const seconds = await read("Seconds.md");
  assert.equal(seconds.stats.createdTime, "03:04:45 AM | 01-02-2023");
  assert.equal(seconds.statProvenance.createdTime.precision, "second");

  for (const [filePath, expected] of [["Spaced fence.md", 1], ["Nameless.md", 2]]) {
    const result = await read(filePath);
    assert.deepEqual(result.content.frontmatter, { a: expected });
    const key = await call("obsidian_get_frontmatter", { filePath, key: "a" });
    assert.equal(key.value, expected);
  }
  assert.deepEqual((await read("Spaced fence.md")).content.tags, ["visible"]);

  await writeFile(settings, JSON.stringify({ ...fdmSettings, enableCreateTime: false }));
  await delay(2_100);
  const disabled = await read("A.md");
  assert.equal(disabled.stats.createdTime, "N/A");
  assert.deepEqual(disabled.statProvenance.createdTime, { source: "unavailable", reason: "creation_tracking_disabled" });

  await rename(settings, path.join(fdm, "data-off.json"));
  await delay(2_100);
  const withoutPolicy = await read("A.md");
  assert.equal(withoutPolicy.content.frontmatter["création"], "2023-01-02T03:04");
  assert.equal(withoutPolicy.stats.createdTime, "N/A");
  assert.deepEqual(withoutPolicy.statProvenance.createdTime, { source: "unavailable", reason: "policy_unavailable" });
  assert.equal(withoutPolicy.stats.modifiedTime, a.stats.modifiedTime);

  console.log("PASS headless note stats, creation policy guards, and shared YAML parsing (equal timestamps: " + Boolean(equal) + ")");
} finally {
  await client.close();
  await rm(vault, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
