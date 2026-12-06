import "./test-support/isolated-state.mjs";

// The capability manifest and the Operon read tools must agree on a headless
// runtime. Three states are distinct: live (settings present, reads ready),
// degraded (tasks served from the filesystem without Operon settings) and
// unavailable (nothing served). A client that reads the manifest must never
// find "unavailable" for a read tool that answers with tasks.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withOperonClient, callOperon } from "./operon-headless-parity.mjs";

const root = await mkdtemp(path.join(tmpdir(), "test-operon-manifest-coherence-"));
const note = [
  "# Synthetic fixture", "",
  "- [ ] Deliver {{operonId:: coh0001}}",
  "- [ ] Review {{operonId:: coh0002}}",
].join("\n");
const settings = {
  schemaVersion: 3, settings: { language: "en" },
  taxonomy: {
    pipelines: { pipelines: [{ id: "p", name: "CN", description: null, statuses: [
      { id: "s0", label: "Open", isFinished: false, isCancelled: false },
    ] }], defaultPipelineName: "CN" },
    priorities: { priorities: [], defaultPriority: null },
    keyMappings: { system: [], custom: [] },
  },
};

async function fixture(name, withSettings) {
  const vault = path.join(root, name, "vault");
  const cache = path.join(root, name, "cache");
  await mkdir(path.join(vault, ".obsidian", "plugins", "operon"), { recursive: true });
  await mkdir(cache, { recursive: true });
  await writeFile(path.join(vault, "Tasks.md"), note, "utf8");
  if (withSettings) {
    await writeFile(path.join(vault, ".obsidian", "plugins", "operon", "data.json"), JSON.stringify(settings), "utf8");
  }
  return { vault, cache };
}

async function observe(options) {
  return withOperonClient({ ...options, mode: "headless-readonly", profile: "full" }, async client => {
    const list = await callOperon(client, "operon_list_tasks", { forceRefresh: true }, true);
    const status = await callOperon(client, "obsidian_runtime_status");
    const read = status.capabilityManifest.capabilities.find(row => row.id === "operon-read");
    return { list, read };
  });
}

const served = list => !list.error && Array.isArray(list.tasks) && list.tasks.length > 0;

try {
  // Degraded: no Operon settings, tasks still decoded from the vault.
  const degraded = await observe(await fixture("degraded", false));
  console.log(JSON.stringify({ degradedObserved: {
    listed: degraded.list.tasks?.length ?? null, error: degraded.list.error?.details?.reasonCode ?? null,
    freshness: degraded.list.freshness ?? null,
    manifest: { state: degraded.read.state, available: degraded.read.available, reasonCode: degraded.read.reasonCode },
  } }));
  assert.ok(served(degraded.list), "operon_list_tasks serves the filesystem tasks without data.json");
  assert.equal(degraded.list.source, "filesystem");
  assert.ok(degraded.list.limitations.some(text => text.includes("data.json is absent")));
  assert.notEqual(degraded.read.state, "unavailable",
    "manifest must not declare operon-read unavailable while operon_list_tasks answers");
  assert.equal(degraded.read.available, true);
  assert.equal(degraded.read.state, "degraded");
  assert.equal(degraded.read.reasonCode, "operon_snapshot_fallback");

  // Live: settings present and the cache refreshed from the filesystem.
  const live = await observe(await fixture("live", true));
  assert.ok(served(live.list));
  assert.equal(live.read.state, "ready");
  assert.equal(live.read.reasonCode, "ready");

  // Unavailable: no shared cache, nothing is served.
  const unavailable = await observe({ ...(await fixture("unavailable", false)), cacheEnabled: false });
  assert.ok(!served(unavailable.list), "nothing is served without the shared cache");
  assert.equal(unavailable.list.error?.details?.reasonCode, "operon_filesystem_cache_unavailable");
  assert.equal(unavailable.read.state, "unavailable");
  assert.equal(unavailable.read.available, false);

  console.log(JSON.stringify({
    degraded: { served: degraded.list.tasks.length, freshness: degraded.list.freshness, manifest: degraded.read.state, reasonCode: degraded.read.reasonCode },
    live: { served: live.list.tasks.length, manifest: live.read.state },
    unavailable: { refusal: unavailable.list.error.details.reasonCode, manifest: unavailable.read.state },
  }));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
