import "./test-support/isolated-state.mjs";
import { isolatedStateEnv } from "./test-support/isolated-state.mjs";

import { isDeepStrictEqual } from "node:util";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { compileSavedFilterOrder } from "../dist/services/operon/filesystemFilters.js";

const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));
export async function withOperonClient({ vault, cache, mode, url, token, profile = "tasks",
  localReads = mode.startsWith("headless-"), cacheEnabled = true, timeZone = "", processTimeZone = process.env.TZ,
  serverPath = server }, run) {
  const client = new Client({ name: "operon-headless-parity", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: cache,
    env: {
      ...isolatedStateEnv(),
      APPDATA: cache,
      OBSIDIAN_VAULT: vault,
      OBSIDIAN_RUNTIME_MODE: mode,
      OBSIDIAN_CACHE_SOURCE: "filesystem",
      OBSIDIAN_ENABLE_CACHE: String(cacheEnabled),
      ...(localReads !== "" && { OBSIDIAN_HEADLESS_OPERON_READS: String(localReads) }),
      OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(cache, mode + ".sqlite"),
      OBSIDIAN_BASE_URL: url ?? "http://127.0.0.1:9",
      OBSIDIAN_API_KEY: token ?? "",
      OBSIDIAN_VERIFY_SSL: process.env.OPERON_PARITY_VERIFY_SSL ?? "true",
      MCP_TRANSPORT_TYPE: "stdio",
      MCP_TOOL_PROFILE: profile,
      MCP_WRITE_MODE: "readonly",
      OPERON_MUTATIONS_ENABLED: "false",
      OPERON_TIMEZONE: timeZone ?? "",
      ...(processTimeZone === undefined ? {} : { TZ: processTimeZone }),
      SEMANTIC_SEARCH_PREWARM: "false",
      MCP_LOG_LEVEL: "error",
    },
    stderr: "pipe",
  });
  // Drain process diagnostics without putting source text or local configuration in reports.
  transport.stderr?.resume();
  try {
    await client.connect(transport);
    return await run(client);
  } finally {
    await transport.close();
  }
}

export async function callOperon(client, name, args = {}, allowError = false) {
  const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
  let result;
  try { result = JSON.parse(reply.content[0].text); }
  catch { throw new Error(name + " returned an invalid parity response."); }
  if (reply.isError && !allowError) throw new Error(name + " failed: " + (result.code ?? result.error?.code ?? "unknown"));
  return result;
}

async function allTasks(client, expectedSource, forceRefresh, name = "operon_list_tasks", query = {}) {
  const tasks = [];
  const seen = new Set();
  let cursor;
  let total;
  do {
    const page = await callOperon(client, name, {
      includeProperties: true, limit: 100, ...query, cursor, forceRefresh: forceRefresh && (expectedSource === "filesystem" || cursor === undefined),
    });
    total ??= page.total;
    if (page.source !== expectedSource || page.partial || page.stale ||
        !Array.isArray(page.tasks) || page.count !== page.tasks.length || page.total !== total) {
      throw new Error("Parity requires a settled " + expectedSource + " task page.");
    }
    tasks.push(...page.tasks);
    cursor = page.hasMore ? page.nextCursor : undefined;
    if (page.hasMore && (!cursor || seen.has(cursor))) throw new Error("Invalid parity continuation.");
    seen.add(cursor);
    if (seen.size > 10_000) throw new Error("Parity page limit exceeded.");
  } while (cursor);
  if (tasks.length !== total) throw new Error("Incomplete Operon parity results.");
  return tasks;
}

export function compareTasks(live, filesystem) {
  const differing = [];
  const index = (tasks) => {
    const result = new Map();
    for (const row of tasks) {
      if (result.has(row.operonId)) throw new Error("Duplicate Operon identity in parity input.");
      result.set(row.operonId, row);
    }
    return result;
  };
  const a = index(live);
  const b = index(filesystem);
  // These fields describe the read authority or depend on the copy's mtime.
  const ignored = new Set(["sourceKind", "revision", "sourceMtime", "bridgeVersion", "operonVersion"]);
  for (const id of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const left = a.get(id);
    const right = b.get(id);
    const fields = left && right
      ? [...new Set([...Object.keys(left), ...Object.keys(right)])]
        .filter(field => !ignored.has(field) && !isDeepStrictEqual(left[field], right[field])).sort()
      : [left ? "missing-in-filesystem" : "missing-in-live"];
    // Keep field names for fixture assertions. The CLI only prints counts.
    if (fields.length) differing.push({ operonId: id, fields });
  }
  return differing;
}

export async function runParity(liveClient, filesystemClient) {
  const [live, filesystem] = await Promise.allSettled([
    allTasks(liveClient, "operon-live", true), allTasks(filesystemClient, "filesystem", true),
  ]);
  if (live.status === "rejected") throw live.reason;
  if (filesystem.status === "rejected") throw filesystem.reason;
  const surfaces = await compareSurfaces(liveClient, filesystemClient, live.value);
  return { liveCount: live.value.length, filesystemCount: filesystem.value.length,
    differences: compareTasks(live.value, filesystem.value), surfaces };
}

export function compareConfigurations(live, filesystem) {
  if (isDeepStrictEqual(live.configuration, filesystem.configuration)) return "equal";
  const left = structuredClone(live.configuration);
  const right = structuredClone(filesystem.configuration);
  const declared = new Map((filesystem.configurationDifferences ?? []).map(row => [row.field, row.status]));
  const bridgeDefaults = {
    language: "auto", "workflow.language": "auto", "creation.fileTaskParentInlineTargetMode": "",
    "creation.fileTaskParentFileTargetMode": "", "indexing.fullReindexOnStartup": false,
    "indexing.indexEventDebounceMs": 0, "docs.folder": "", "docs.autoUpdateEnabled": false,
  };
  for (const [field, fallback] of Object.entries(bridgeDefaults)) {
    const [section, key] = field.split(".");
    if (declared.get(field) !== "disk" || (key ? left[section]?.[key] : left[section]) !== fallback) continue;
    for (const value of [left, right]) {
      if (key && value[section]) delete value[section][key];
      else delete value[section];
    }
  }
  for (const value of [left, right]) {
    if (Array.isArray(value.keys)) {
      const omitSync = declared.get("keys.sync") === "disk" && live.configuration.keys?.every(row => row.sync === null);
      value.keys = value.keys.map(({ sync, ...row }) => omitSync ? row : { ...row, sync })
        .sort((a, b) => a.canonicalKey.localeCompare(b.canonicalKey));
    }
    if (Array.isArray(value.creation?.availableFileTaskTemplates)) {
      const templates = value.creation.availableFileTaskTemplates
        .filter(template => declared.get("creation.availableFileTaskTemplates.folder") !== "unknown" || template.kind !== "folder");
      if (declared.get("creation.availableFileTaskTemplates.name") === "derived") {
        for (const template of templates) if (template.kind === "builtin-pipeline-minimal") delete template.name;
      }
      value.creation.availableFileTaskTemplates = templates.sort((a, b) => a.id.localeCompare(b.id));
    }
  }
  // The known Bridge gap has an empty catalog; compare filter definitions if live provides them.
  if (declared.get("views.filters") === "disk" && left.views?.filters?.length === 0 && right.views) {
    delete left.views.filters;
    delete right.views.filters;
  }
  return isDeepStrictEqual(left, right) ? "known" : "different";
}

export function parityHasUnexpectedDifferences(result) {
  return result.differences.length > 0 || Object.values(result.surfaces).some(surface => surface.different > 0);
}

export function groupSavedFilterTasks(tasks, compare) {
  const groups = [];
  let first;
  for (const task of tasks) {
    if (!first || compare(first, task) !== 0) {
      groups.push([]);
      first = task;
    }
    groups.at(-1).push(task.operonId);
  }
  return groups.map(ids => ids.sort());
}

const savedFilterTool = "operon_query_saved_filter";
const availableFilterPage = page => !page.error && page.ok === true && !page.stale && !page.partial;

async function collectSavedFilter(client, args, firstPage) {
  const tasks = [];
  const seen = new Set();
  let page = firstPage;
  while (true) {
    if (!availableFilterPage(page) || page.total !== firstPage.total ||
        !Array.isArray(page.tasks) || page.count !== page.tasks.length) {
      throw new Error("Parity requires a settled saved-filter page.");
    }
    tasks.push(...page.tasks);
    if (!page.hasMore) break;
    const cursor = page.nextCursor;
    if (!cursor || !page.tasks.length || seen.has(cursor) || seen.size >= 10_000) {
      throw new Error("Invalid saved-filter parity continuation.");
    }
    seen.add(cursor);
    page = await callOperon(client, savedFilterTool, { ...args, cursor });
  }
  if (tasks.length !== firstPage.total || new Set(tasks.map(task => task.operonId)).size !== tasks.length) {
    throw new Error("Incomplete or duplicate saved-filter parity results.");
  }
  return tasks;
}

export async function compareSurfaces(live, filesystem, tasks) {
  const report = {};
  const record = (name, classify) => {
    const counts = report[name] ??= { equal: 0, different: 0, unavailable: 0 };
    if (classify === "known") counts.known ??= 0;
    counts[classify]++;
  };
  const pair = (name, args) => Promise.all([
    callOperon(live, name, args, true), callOperon(filesystem, name, args, true),
  ]);
  const compare = async (name, args, project) => {
    const [a, b] = await pair(name, args);
    if ([a, b].some(result => result.error || result.result?.ok === false ||
        (result.ok === false && (name !== "operon_validate" || !Array.isArray(result.violations))))) {
      record(name, "unavailable");
    } else record(name, name === "operon_get_configuration"
      ? compareConfigurations(a, b)
      : isDeepStrictEqual(project(a), project(b)) ? "equal" : "different");
    return [a, b];
  };
  const identity = task => task.identity?.operonId ?? task.operonId;
  const assigneeLists = tasks.map(task => task.fields?.assignees)
    .filter(value => Array.isArray(value) && value.length && value.every(item => typeof item === "string"));
  const assignees = assigneeLists.find(value => value.length >= 2) ?? assigneeLists[0];
  for (const name of ["operon_list_tasks", "operon_query_tasks"]) {
    const surface = name + "_fieldIncludes";
    if (!assignees) {
      record(surface, "unavailable");
      continue;
    }
    const selectors = [assignees[0].toLowerCase()];
    if (assignees.length >= 2) selectors.push(assignees.slice(0, 2).reverse());
    for (const selector of selectors) {
      const query = { fieldIncludes: { assignees: selector } };
      const pairs = await Promise.allSettled([
        allTasks(live, "operon-live", false, name, query),
        allTasks(filesystem, "filesystem", true, name, query),
      ]);
      if (pairs.some(result => result.status === "rejected")) {
        record(surface, pairs.every(result => result.status === "rejected") ? "unavailable" : "different");
      } else {
        record(surface, compareTasks(pairs[0].value, pairs[1].value).length ? "different" : "equal");
      }
    }
  }
  const [settingsLive, settingsFilesystem] = await compare("operon_get_configuration", {}, result => result.configuration);
  await compare("operon_validate", {}, result => [result.taskCount, result.summary, result.violations]);
  const roots = tasks.filter(task => task.parentTask || task.blocking?.length || task.blockedBy?.length).slice(0, 10);
  for (const task of roots) {
    await compare("operon_get_relationships", { operonId: task.operonId, depth: 1 }, result => ({
      ids: result.result.tasks.map(identity).sort(),
      edges: Object.entries(result.result.relationships).flatMap(([origin, edges]) =>
        edges.map(edge => [origin, edge.kind, edge.sourceOperonId, edge.targetOperonId].join("\0"))).sort(),
    }));
  }
  if (!roots.length) record("operon_get_relationships", "unavailable");
  const configuration = settingsFilesystem.configuration;
  const filters = new Map([
    ...(settingsLive.configuration?.views?.filters ?? []),
    ...(configuration?.views?.filters ?? []),
  ].map(filter => [filter.id, filter.definition]));
  const determinism = "operon_query_saved_filter_determinism";
  if (!filters.size) {
    record(savedFilterTool, "unavailable");
    record(determinism, "unavailable");
  }
  for (const [filterSetId, definition] of filters) {
    const args = { filterSetId, limit: 100 };
    const localArgs = { ...args, forceRefresh: true };
    const [a, b] = await Promise.all([
      callOperon(live, savedFilterTool, args, true),
      callOperon(filesystem, savedFilterTool, localArgs, true),
    ]);
    if (availableFilterPage(b)) {
      const filesystemTasks = await collectSavedFilter(filesystem, localArgs, b);
      const alternate = { ...localArgs, limit: 17 };
      const repeated = await collectSavedFilter(filesystem, alternate, await callOperon(filesystem, savedFilterTool, alternate));
      record(determinism, isDeepStrictEqual(filesystemTasks.map(identity), repeated.map(identity)) ? "equal" : "different");
      if (availableFilterPage(a) && configuration && definition) {
        const liveTasks = await collectSavedFilter(live, args, a);
        const compareKeys = compileSavedFilterOrder(definition, configuration);
        record(savedFilterTool, isDeepStrictEqual(groupSavedFilterTasks(liveTasks, compareKeys),
          groupSavedFilterTasks(filesystemTasks, compareKeys)) ? "equal" : "different");
        continue;
      }
    } else {
      record(determinism, "unavailable");
    }
    record(savedFilterTool, "unavailable");
  }
  return report;
}

async function main() {
  const [requestedVault] = process.argv.slice(2);
  const { OPERON_PARITY_LOCAL_REST_URL: url, OPERON_PARITY_LOCAL_REST_KEY: token } = process.env;
  if (!requestedVault || !url || !token) {
    throw new Error("Usage: node scripts/operon-headless-parity.mjs <disposable-vault-copy> with OPERON_PARITY_LOCAL_REST_URL and OPERON_PARITY_LOCAL_REST_KEY.");
  }
  const target = new URL(url);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) || !["http:", "https:"].includes(target.protocol) ||
      target.username || target.password || target.search || target.hash) {
    throw new Error("Parity expects a loopback Obsidian Local REST URL.");
  }
  const vault = await realpath(requestedVault).catch(() => { throw new Error("Could not locate the disposable vault copy."); });
  // Check an opt-in marker through REST as well as disk so an unrelated Desktop
  // vault is never used merely because it happens to be listening on the port.
  const markerName = "operon-parity-copy.md";
  const marker = await readFile(path.join(vault, markerName), "utf8")
    .catch(() => { throw new Error("Create a disposable copy marker first."); });
  if (!/^operon-parity-copy: [a-f0-9-]{36}\r?\n?$/iu.test(marker)) throw new Error("Create a disposable copy marker first.");
  // Use the same REST client as the MCP, including its explicit TLS setting.
  const { default: axios } = await import("axios");
  const { Agent } = await import("node:https");
  const markerUrl = new URL("/vault/" + markerName, target);
  const response = await axios.get(markerUrl.href, {
    headers: { Authorization: "Bearer " + token, Accept: "text/markdown" },
    httpsAgent: new Agent({ rejectUnauthorized: process.env.OPERON_PARITY_VERIFY_SSL !== "false" }),
    timeout: 10_000, maxRedirects: 0, responseType: "text",
  }).catch(() => { throw new Error("Local REST could not read the disposable copy marker."); });
  if (response.data.trim() !== marker.trim()) throw new Error("Local REST does not serve this disposable vault copy.");
  const cache = await mkdtemp(path.join(tmpdir(), "operon-parity-"));
  try {
    const result = await withOperonClient({ vault, cache, mode: "live", url, token }, live =>
      withOperonClient({ vault, cache, mode: "headless-readonly" }, fs => runParity(live, fs)));
    const { differences, ...counts } = result;
    console.log(JSON.stringify({ ...counts, differingTasks: differences.length }, null, 2));
    if (parityHasUnexpectedDifferences(result)) process.exitCode = 1;
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
