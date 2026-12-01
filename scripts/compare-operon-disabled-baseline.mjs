// Manual comparison requiring two builds. CI runs its own self-contained inertia tests.
// Usage: node scripts/compare-operon-disabled-baseline.mjs <built-main/dist/index.js>
import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withOperonClient } from "./operon-headless-parity.mjs";

const baseline = process.argv[2];
assert.ok(baseline, "Provide the baseline server entry point built from main.");
const root = await mkdtemp(path.join(tmpdir(), "operon-disabled-"));
const vault = path.join(root, "vault");
const operations = {
  operon_list_tasks: {},
  operon_query_saved_filter: { filterSetId: "synthetic" },
  operon_get_relationships: { operonId: "task001" },
};

function stableReply(value) {
  return JSON.parse(JSON.stringify(value)
    .replace(/"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/gu, '"<uuid>"')
    .replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/gu, '"<timestamp>"')
    .replace(/"(durationMs|elapsedMs|snapshotAgeMs|lastRefreshAt|timestamp|requestId)":\s?[^,}]+/gu, '"$1":"<value>"'));
}

async function observe(options) {
  await mkdir(options.cache);
  return withOperonClient(options, async client => {
    const { tools } = await client.listTools();
    const catalog = tools.map(({ name, description, inputSchema, _meta }) => ({ name, description, inputSchema, _meta }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const replies = {};
    for (const [name, args] of Object.entries(operations)) {
      if (!catalog.some(tool => tool.name === name)) continue;
      const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
      replies[name] = { isError: reply.isError ?? false, body: stableReply(JSON.parse(reply.content[0].text)) };
    }
    return { catalog, replies };
  });
}

let matched = 0;
try {
  const settings = path.join(vault, ".obsidian", "plugins", "operon");
  await mkdir(settings, { recursive: true });
  await writeFile(path.join(settings, "manifest.json"), JSON.stringify({ version: "4.6.0" }));
  await writeFile(path.join(settings, "data.json"), JSON.stringify({ pipelines: [] }));
  await writeFile(path.join(vault, "Task.md"), "- [ ] Synthetic task {{operonId:: task001}}");
  for (const profile of ["standard", "authoring", "tasks", "operational", "full"]) {
    for (const mode of ["live", "hybrid", "headless-readonly", "headless-guarded", "headless-filesystem"]) {
      // The baseline has no opt-in. The candidate must match its catalog and tool results
      // both with the environment variable absent and when it is explicitly false.
      const options = { vault, profile, mode, localReads: "", processTimeZone: "UTC", token: "synthetic" };
      const label = profile + "-" + mode;
      const expected = await observe({ ...options, cache: path.join(root, label + "-base"), serverPath: path.resolve(baseline) });
      for (const localReads of ["", false]) {
        const actual = await observe({ ...options, localReads, cache: path.join(root, label + "-" + localReads) });
        assert.deepEqual(actual, expected, label + " opt-in " + (localReads === "" ? "absent" : "false"));
        matched++;
      }
    }
  }
  console.log("Operon disabled matches main in " + matched + " configurations.");
} finally {
  await rm(root, { force: true, recursive: true, maxRetries: 3, retryDelay: 100 });
}
