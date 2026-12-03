import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withOperonClient } from "./operon-headless-parity.mjs";
import { ORACLE_VERSION_UNVERIFIED } from "../dist/services/headlessOracleVersions.js";
import versions from "../src/services/nativeOracleVersions.json" with { type: "json" };

const root = await mkdtemp(join(tmpdir(), "oracle-version-policy-"));
const vault = join(root, "vault");
const write = async (relative, value) => {
  const target = join(vault, relative);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(value));
};
async function invoke(client, name, args = {}) {
  const response = await client.callTool({ name, arguments: args });
  return { isError: response.isError, body: JSON.parse(response.content[0].text) };
}
async function refused(client, name) {
  const result = await invoke(client, name);
  assert.equal(result.isError, true);
  assert.equal(result.body.error.code, "SERVICE_UNAVAILABLE");
  assert.equal(result.body.error.details.reasonCode, ORACLE_VERSION_UNVERIFIED);
}
const server = (oraclePolicy, execute) =>
  withOperonClient({ vault, cache: root, mode: "headless-readonly", profile: "full", oraclePolicy }, execute);

try {
  await mkdir(vault);
  await server("strict", async client => {
    const tools = (await client.listTools()).tools.map(tool => tool.name);
    assert.ok(tools.includes("bases_list") && tools.includes("operon_list_tasks"), "compatibility must not hide tools");
    await refused(client, "bases_list");
    await refused(client, "operon_list_tasks");
    await refused(client, "operon_status");
    const result = await invoke(client, "obsidian_runtime_status");
    assert.equal(result.isError ?? false, false);
    assert.deepEqual(result.body.oracleVersions, { policy: "strict", observed: { obsidian: null, operon: null, basesBridge: null },
      verified: versions, bases: false, operon: false });
    const capability = result.body.capabilityManifest.capabilities.find(row => row.id === "operon-read");
    assert.equal(capability.available, false);
    assert.equal(capability.reasonCode, ORACLE_VERSION_UNVERIFIED);
  });

  await write(".obsidian/optimike-oracle-versions.json", { obsidian: versions.obsidian });
  await write(".obsidian/plugins/obsidian-bases-bridge/manifest.json", { id: "obsidian-bases-bridge", version: versions.basesBridge });
  await write(".obsidian/plugins/operon/manifest.json", { id: "operon", version: "99.99.99" });
  await server("strict", async client => {
    assert.equal((await invoke(client, "bases_list")).isError ?? false, false);
    await refused(client, "operon_list_tasks");
    await write(".obsidian/plugins/operon/manifest.json", { id: "operon", version: versions.operon });
    await refused(client, "operon_list_tasks");
  });

  await server("strict", async client => {
    assert.equal((await invoke(client, "bases_list")).isError ?? false, false);
    assert.equal((await invoke(client, "operon_list_tasks")).isError ?? false, false);
  });

  await write(".obsidian/plugins/obsidian-bases-bridge/manifest.json", { id: "different-plugin", version: versions.basesBridge });
  await server("strict", async client => {
    await refused(client, "bases_list");
    assert.equal((await invoke(client, "operon_list_tasks")).isError ?? false, false);
  });

  await write(".obsidian/optimike-oracle-versions.json", { obsidian: "1.8.10" });
  await server("strict", async client => {
    await refused(client, "bases_list");
    await refused(client, "operon_list_tasks");
  });
  await server("off", async client => {
    assert.equal((await invoke(client, "bases_list")).isError ?? false, false);
    assert.equal((await invoke(client, "operon_list_tasks")).isError ?? false, false);
  });
  console.log("Headless oracle version policy and independent domain gates passed.");
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
