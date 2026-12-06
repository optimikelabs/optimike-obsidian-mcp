import "./test-support/isolated-state.mjs";

// The capability manifest and the Operon read tools must agree on a headless
// runtime. Three states are distinct: live (settings present, reads ready),
// degraded (tasks served from the filesystem without Operon settings, or
// served only for the scopes that exclude an unreadable note) and unavailable
// (nothing served). A client that reads the manifest must never find
// "unavailable" for a read tool that answers with tasks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

// Makes one note unreadable to this process: mode 000 on Linux and macOS, a
// read-data deny entry for Everyone on Windows, where chmod cannot remove read
// access. The witness fails instead of skipping when the denial has no effect
// (for example when it runs as root).
async function denyRead(file) {
  if (process.platform === "win32") execFileSync("icacls", [file, "/deny", "*S-1-1-0:(RD)"], { stdio: "ignore" });
  else await chmod(file, 0o000);
  const readable = await readFile(file, "utf8").then(() => true, () => false);
  assert.equal(readable, false, "the witness needs a note this process cannot read; do not run it as root");
}

async function restoreRead(file) {
  if (process.platform === "win32") execFileSync("icacls", [file, "/remove:d", "*S-1-1-0"], { stdio: "ignore" });
  else await chmod(file, 0o644);
}

// One unreadable note: the cache refresh fails on it and reports status
// "error", yet reads whose scope excludes that note still answer.
async function observeUnreadable(name, withSettings, excludePatterns) {
  const { vault, cache } = await fixture(name, withSettings);
  await mkdir(path.join(vault, "Ok"), { recursive: true });
  await writeFile(path.join(vault, "Ok", "Open.md"), "- [ ] Readable {{operonId:: coh0003}}", "utf8");
  const locked = path.join(vault, "Locked.md");
  await writeFile(locked, "- [ ] Hidden {{operonId:: coh0004}}", "utf8");
  await denyRead(locked);
  try {
    return await withOperonClient({ vault, cache, mode: "headless-readonly", profile: "full", excludePatterns }, async client => {
      const scoped = await callOperon(client, "operon_query_tasks", { forceRefresh: true, pathIncludes: ["Ok/"] }, true);
      const unscoped = await callOperon(client, "operon_query_tasks", { forceRefresh: true }, true);
      const status = await callOperon(client, "obsidian_runtime_status");
      const read = status.capabilityManifest.capabilities.find(row => row.id === "operon-read");
      return { scoped, unscoped, cache: status.sharedCache, read };
    });
  } finally {
    await restoreRead(locked);
  }
}

function assertUnreadable(label, observed) {
  console.log(JSON.stringify({ [label]: {
    scopedServed: observed.scoped.tasks?.map(task => task.operonId) ?? null,
    scopedError: observed.scoped.error?.details?.reasonCode ?? null,
    unscopedError: observed.unscoped.error?.details?.reasonCode ?? null,
    cache: { ready: observed.cache?.ready, status: observed.cache?.status },
    manifest: { state: observed.read.state, available: observed.read.available,
      reasonCode: observed.read.reasonCode, nextAction: observed.read.nextAction },
  } }));
  assert.deepEqual(observed.scoped.tasks?.map(task => task.operonId), ["coh0003"],
    "a read whose scope excludes the unreadable note still answers");
  assert.equal(observed.unscoped.error?.details?.reasonCode, "operon_filesystem_note_unreadable");
  assert.equal(observed.cache?.status, "error");
  assert.equal(observed.cache?.ready, false);
  assert.notEqual(observed.read.state, "unavailable",
    "manifest must not declare operon-read unavailable while scoped reads answer");
  assert.equal(observed.read.available, true);
  assert.equal(observed.read.state, "degraded");
  assert.equal(observed.read.reasonCode, "operon_notes_unreadable");
  assert.equal(observed.read.nextAction, "check_vault_filesystem");
}

// Custom vault exclusions: every disk task read is refused, so the manifest
// must report operon-read unavailable, never ready nor degraded.
function assertExcluded(label, observed, refusals) {
  console.log(JSON.stringify({ [label]: {
    refusals, cache: observed.cache ? { ready: observed.cache.ready, status: observed.cache.status } : undefined,
    manifest: { state: observed.read.state, available: observed.read.available,
      reasonCode: observed.read.reasonCode, nextAction: observed.read.nextAction },
  } }));
  for (const refusal of refusals) assert.equal(refusal, "operon_filesystem_inventory_incomplete");
  assert.equal(observed.read.state, "unavailable",
    "manifest must declare operon-read unavailable while custom exclusions refuse every task read");
  assert.equal(observed.read.available, false);
  assert.equal(observed.read.reasonCode, "operon_vault_exclusions_configured");
  assert.equal(observed.read.nextAction, "use_live_runtime");
}

async function observeExcluded(name, withSettings) {
  const { vault, cache } = await fixture(name, withSettings);
  await mkdir(path.join(vault, "Ok"), { recursive: true });
  await writeFile(path.join(vault, "Ok", "Open.md"), "- [ ] Readable {{operonId:: coh0003}}", "utf8");
  return withOperonClient({ vault, cache, mode: "headless-readonly", profile: "full", excludePatterns: "Archive/**" }, async client => {
    const list = await callOperon(client, "operon_list_tasks", { forceRefresh: true }, true);
    const scoped = await callOperon(client, "operon_query_tasks", { forceRefresh: true, pathIncludes: ["Ok/"] }, true);
    const status = await callOperon(client, "obsidian_runtime_status");
    const read = status.capabilityManifest.capabilities.find(row => row.id === "operon-read");
    return { list, scoped, cache: status.sharedCache, read };
  });
}

// An Operon configuration file that the reads load but cannot parse (the
// plugin manifest.json, state/pinned-tasks.json, data.json): every task read
// is refused, so the manifest must report operon-read unavailable, never ready
// nor degraded, whatever the cache state and the exclusion settings.
async function observeInvalidConfiguration(name, { withSettings, file, locked = false, excludePatterns }) {
  const { vault, cache } = await fixture(name, withSettings);
  await mkdir(path.join(vault, "Ok"), { recursive: true });
  await writeFile(path.join(vault, "Ok", "Open.md"), "- [ ] Readable {{operonId:: coh0003}}", "utf8");
  const plugin = path.join(vault, ".obsidian", "plugins", "operon");
  await mkdir(path.join(plugin, "state"), { recursive: true });
  await writeFile(path.join(plugin, file), "{", "utf8");
  const lockedNote = path.join(vault, "Locked.md");
  if (locked) {
    await writeFile(lockedNote, "- [ ] Hidden {{operonId:: coh0004}}", "utf8");
    await denyRead(lockedNote);
  }
  try {
    return await withOperonClient({ vault, cache, mode: "headless-readonly", profile: "full", excludePatterns }, async client => {
      const refusals = {};
      for (const [tool, args] of [
        ["operon_list_tasks", { forceRefresh: true }],
        ["operon_query_tasks", { forceRefresh: true, pathIncludes: ["Ok/"] }],
        ["operon_get_task", { operonId: "coh0003" }],
        ["operon_get_relationships", { operonId: "coh0003" }],
      ]) {
        const result = await callOperon(client, tool, args, true);
        refusals[tool] = result.error?.details?.reasonCode ?? (Array.isArray(result.tasks) || result.task ? "served" : "other");
      }
      const status = await callOperon(client, "obsidian_runtime_status");
      const read = status.capabilityManifest.capabilities.find(row => row.id === "operon-read");
      return { refusals, cache: status.sharedCache, read };
    });
  } finally {
    if (locked) await restoreRead(lockedNote);
  }
}

function assertInvalidConfiguration(label, observed) {
  console.log(JSON.stringify({ [label]: {
    refusals: observed.refusals,
    cache: { ready: observed.cache?.ready, status: observed.cache?.status },
    manifest: { state: observed.read.state, available: observed.read.available,
      reasonCode: observed.read.reasonCode, nextAction: observed.read.nextAction },
  } }));
  for (const [tool, refusal] of Object.entries(observed.refusals)) {
    assert.equal(refusal, "operon_filesystem_configuration_invalid", tool + " refuses");
  }
  assert.equal(observed.read.state, "unavailable",
    "manifest must declare operon-read unavailable while an invalid Operon configuration file refuses every task read");
  assert.equal(observed.read.available, false);
  assert.equal(observed.read.reasonCode, "operon_configuration_invalid");
  assert.equal(observed.read.nextAction, "check_vault_filesystem");
}

try {
  // Custom exclusions with one unreadable note: the scoped read is refused.
  const excludedUnreadable = await observeUnreadable("excluded-unreadable", false, "Archive/**");
  assertExcluded("excludedUnreadable", excludedUnreadable, [
    excludedUnreadable.scoped.error?.details?.reasonCode, excludedUnreadable.unscoped.error?.details?.reasonCode]);
  // Invalid Operon configuration files, with a ready cache, with and without
  // settings; then with an unreadable note, and with custom exclusions.
  for (const file of ["manifest.json", "state/pinned-tasks.json"]) {
    for (const withSettings of [true, false]) {
      const label = `invalid ${file} ${withSettings ? "with" : "without"} settings`;
      const observed = await observeInvalidConfiguration(label.replace(/[^a-z]+/gu, "-"), { withSettings, file });
      assert.equal(observed.cache?.ready, true);
      assertInvalidConfiguration(label, observed);
    }
  }
  for (const withSettings of [true, false]) {
    assertInvalidConfiguration(`invalid manifest.json and unreadable note ${withSettings ? "with" : "without"} settings`,
      await observeInvalidConfiguration(`invalid-locked-${withSettings}`, { withSettings, file: "manifest.json", locked: true }));
  }
  assertInvalidConfiguration("invalid data.json",
    await observeInvalidConfiguration("invalid-data", { withSettings: false, file: "data.json" }));
  assertInvalidConfiguration("invalid data.json with custom exclusions",
    await observeInvalidConfiguration("invalid-data-excluded", { withSettings: false, file: "data.json", excludePatterns: "Archive/**" }));
  assertInvalidConfiguration("invalid manifest.json with custom exclusions",
    await observeInvalidConfiguration("invalid-manifest-excluded", { withSettings: true, file: "manifest.json", excludePatterns: "Archive/**" }));
  // Custom exclusions with a healthy cache, with and without Operon settings.
  for (const withSettings of [true, false]) {
    const excluded = await observeExcluded(withSettings ? "excluded-configured" : "excluded", withSettings);
    assert.equal(excluded.cache?.ready, true);
    assertExcluded(withSettings ? "excludedWithSettings" : "excludedWithoutSettings", excluded, [
      excluded.list.error?.details?.reasonCode, excluded.scoped.error?.details?.reasonCode]);
  }

  // Cache in error after one unreadable note, with and without Operon settings.
  const unreadable = await observeUnreadable("unreadable", false);
  assertUnreadable("unreadableWithoutSettings", unreadable);
  const unreadableConfigured = await observeUnreadable("unreadable-configured", true);
  assertUnreadable("unreadableWithSettings", unreadableConfigured);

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
  assert.equal(degraded.read.reasonCode, "operon_settings_unavailable");
  assert.equal(degraded.read.nextAction, "load_or_update_operon");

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
    unreadable: { manifest: unreadable.read.state, reasonCode: unreadable.read.reasonCode },
    unreadableConfigured: { manifest: unreadableConfigured.read.state, reasonCode: unreadableConfigured.read.reasonCode },
  }));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
