import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { load, JSON_SCHEMA } from "js-yaml";
import { compileHeadlessBaseSelection } from "../dist/services/headlessBaseRowFilter.js";
import nativeCapture from "./fixtures/base-row-native-selection.json" with { type: "json" };

const [command, ref, key] = process.argv.slice(2);
if (command === "crash") {
  const { createGovernedNoteReplaceRuntime } = await import("../dist/mcp-server/tools/governedNoteReplaceTools/runtime.js");
  const runtime = createGovernedNoteReplaceRuntime(undefined);
  const apply = runtime.apply.bind(runtime);
  runtime.apply = async (...args) => {
    assert.equal((await apply(...args)).outcome, "committed");
    process.exit(87);
  };
  await runtime.headlessBaseRows.apply(ref, key);
  assert.fail("The test must interrupt the batch after its first committed row");
} else {
  const { isolatedStateEnv } = await import("./test-support/isolated-state.mjs");
  await integration(isolatedStateEnv);
}

async function integration(isolatedStateEnv) {
  const root = await mkdtemp(path.join(os.tmpdir(), "optimike-base-row-patch-"));
  const vault = path.join(root, "vault");
  const { paths: nativePaths, excluded } = nativeCapture;
  const [a, b] = nativePaths;
  const [twin] = excluded;
  const baseId = "Rows.base";
  // Membership capture: native Obsidian 1.15.1 base:query, UTC, case "links-resolve",
  // using the synthetic corpus. Only the returned paths are retained here.
  const base = JSON.stringify(nativeCapture.base);
  const select = compileHeadlessBaseSelection(base, "Main");
  assert.deepEqual([...nativePaths, ...excluded].filter(select), nativePaths);
  // The documented file.name includes the suffix, but the captured engine omitted it.
  assert.throws(() => compileHeadlessBaseSelection(JSON.stringify({ filters: 'file.name == "Source"',
    views: [{ type: "table", name: "Main" }] }), "Main"), error => error.details?.feature === "file_name_semantics");

  const bytes = "\uFEFF---\r\ncréation: 2001-01-01T00:00:00\r\nmodification: 2001-01-01T00:00:00\r\nunknown: { color: blue }\r\npriority: 1\r\noriginalEmpty:\r\n---\r\nBody.\r\n";
  const before = "2001-01-01T00:00:00";
  const keep = "unknown: { color: blue }\r\n";
  const env = {
    ...isolatedStateEnv(),
    OBSIDIAN_RUNTIME_MODE: "headless-guarded",
    OBSIDIAN_VAULT: vault,
    OBSIDIAN_CACHE_SOURCE: "filesystem",
    OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "cache.sqlite"),
    MCP_HEADLESS_GOVERNED_JOURNAL_PATH: path.join(root, "state.sqlite"),
    OBSIDIAN_ENABLE_CACHE: "true",
    MCP_TRANSPORT_TYPE: "stdio", MCP_TOOL_PROFILE: "full",
    MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "enforce",
    MCP_VAULT_INSTRUCTIONS_JOURNAL_PATH: path.join(root, "rules.sqlite"),
    TZ: "UTC", OPTIMIKE_VAULT_TIMEZONE: "UTC",
    MCP_HEADLESS_ALLOW_TRANSIENT_ABSENCE: "true", SEMANTIC_SEARCH_PREWARM: "false",
    MCP_LOG_LEVEL: "error",
  };
  const clients = new Set();
  async function start(overrides = {}) {
    const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], env: { ...env, ...overrides } });
    const client = new Client({ name: "synthetic-base-rows-test", version: "1" });
    clients.add(client);
    await client.connect(transport);
    return client;
  }
  async function call(client, name, args, isError = false) {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(res.isError), isError, JSON.stringify(res));
    return JSON.parse(res.content[0].text);
  }
  const rows = (operation = { op: "set", key: "priority", value: 2 }) =>
    [a, b].map(path => ({ path, operations: [operation] }));
  const patch = (idempotencyKey, rowsToPatch = rows()) => ({ baseId, view: "Main", rows: rowsToPatch, idempotencyKey });
  const plan = (client, input, isError) => call(client, "bases_rows_patch_plan", input, isError);
  const apply = (client, plan, idempotencyKey, isError) => call(client, "bases_rows_patch_apply", { planRef: plan.planRef, idempotencyKey }, isError);
  const read = file => readFile(path.join(vault, file), "utf8");
  const put = async (file, contents) => {
    const filename = path.join(vault, file);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, contents);
  };
  const readRules = (client, filePath) => client.callTool({ name: "obsidian_read_note", arguments: { filePath } });
  try {
    await put(baseId, base);
    for (const note of [a, b, twin]) await put(note, bytes);
    await put("Data/Links/B/AGENTS.md", "# Test instructions\nUse sealed note patches.\n");
    await put(".obsidian/community-plugins.json", '["frontmatter-date-manager"]');
    await put(".obsidian/plugins/frontmatter-date-manager/data.json", JSON.stringify({
      headerCreated: "création", headerUpdated: "modification", dateFormat: "yyyy-MM-dd'T'HH:mm:ss",
      enableAutoUpdate: true, enableCreateTime: true, filterRules: "", minSecondsBetweenSaves: 30,
      enableContentHashCheck: true, hashTrackingMode: "frontmatter",
    }));

    const client = await start();
    const registered = (await client.listTools()).tools.map(tool => tool.name);
    assert.deepEqual(registered.filter(name => name.startsWith("bases_rows_patch_")).sort(),
      ["bases_rows_patch_apply", "bases_rows_patch_plan", "bases_rows_patch_recover", "bases_rows_patch_status"]);
    assert.ok(!registered.includes("bases_upsert_rows"));
    const denied = await plan(client, patch("unread"), true);
    assert.equal(denied.error.details.reasonCode, "vault_instructions_unread");
    await readRules(client, "Data/Links/B/AGENTS.md");
    assert.equal((await plan(client, patch("unselected", [{ ...rows()[0], path: twin }]), true)).error.details.reasonCode,
      "base_row_not_selected");

    await put(baseId, JSON.stringify({ filters: "formula.score > 10", views: [{ name: "Main", type: "table" }] }));
    const unsupported = await plan(client, patch("unsupported"), true);
    assert.equal(unsupported.error.details.reasonCode, "base_row_selection_requires_desktop");
    await put(baseId, JSON.stringify({ ...JSON.parse(base), views: [{ name: "Main", type: "table",
      filters: { or: ['file.ext == "md"', 'note.labels.contains("example")'] } }] }));
    assert.equal((await plan(client, patch("unsupported-view"), true)).error.details.reasonCode,
      "base_row_selection_requires_desktop", "A matching branch cannot conceal an unsupported view filter");
    await put(baseId, base);
    const changed = await plan(client, patch("cas"));
    const external = bytes.replace("priority: 1", "priority: 8");
    await put(b, external);
    const conflict = await apply(client, changed, "cas");
    assert.equal(conflict.outcome, "conflict");
    assert.deepEqual(conflict.rows.map(row => row.status), ["planned", "conflict"]);
    assert.equal(await read(a), bytes);
    assert.equal(await read(b), external);
    await put(b, bytes);

    const malicious = await plan(client, patch("date", rows({ op: "set", key: "modification", value: before })), true);
    assert.equal(malicious.error.code, "FORBIDDEN");
    const writableRows = rows().map(row => ({ ...row, operations: [...row.operations,
      { op: "set", key: "links", value: ["[[Synthetic note|Alias]]", "", null, []] },
      { op: "set", key: "empty", value: "" },
      { op: "set", key: "originalEmpty", value: null },
    ] }));
    const sealed = await plan(client, patch("crash", writableRows));
    assert.equal(sealed.phase, "planned");
    assert.deepEqual(sealed.rows.map(row => row.path), nativePaths);
    assert.equal(await read(a), bytes);
    assert.equal(await read(b), bytes);

    const readonly = await start({ MCP_WRITE_MODE: "readonly", MCP_VAULT_INSTRUCTIONS: "off" });
    assert.equal((await plan(readonly, patch("readonly"), true)).error.code, "FORBIDDEN");
    assert.equal((await apply(readonly, sealed, "crash", true)).error.code, "FORBIDDEN");
    await readonly.close(); clients.delete(readonly);

    const wrongZone = await start({ OPTIMIKE_VAULT_TIMEZONE: "", MCP_VAULT_INSTRUCTIONS: "off" });
    assert.equal((await plan(wrongZone, patch("timezone"), true)).error.details.reasonCode, "headless_date_policy_unavailable");
    await wrongZone.close(); clients.delete(wrongZone);
    if (process.platform === "win32") {
      const windows = await start({ MCP_HEADLESS_ALLOW_TRANSIENT_ABSENCE: "false", MCP_VAULT_INSTRUCTIONS: "off" });
      assert.equal((await plan(windows, patch("windows"), true)).error.details.reasonCode, "headless_atomic_exchange_unavailable");
      await windows.close(); clients.delete(windows);
    }

    const child = fork(new URL(import.meta.url), ["crash", sealed.planRef, "crash"],
      { env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    assert.deepEqual(await once(child, "exit"), [87, null]);
    const status = await call(client, "bases_rows_patch_status", { planRef: sealed.planRef });
    assert.deepEqual(status.rows.map(row => row.status), ["committed", "planned"]);
    assert.equal(status.recoveryAllowed, true);
    const firstBytes = await read(a);
    assert.equal(await read(b), bytes, "status may observe, never start the second row");
    assert.deepEqual((await apply(client, sealed, "crash")).rows.map(row => row.status), ["committed", "planned"]);
    const recovered = await call(client, "bases_rows_patch_recover", { planRef: sealed.planRef, idempotencyKey: "crash" });
    assert.equal(recovered.outcome, "committed");
    assert.deepEqual(recovered.rows.map(row => row.status), ["committed", "committed"]);
    assert.equal(await read(a), firstBytes, "Recovery must not publish the committed row again");
    for (const file of [a, b]) {
      const result = await read(file);
      assert.ok(result.startsWith("\uFEFF---\r\n") && !/(?<!\r)\n/u.test(result));
      assert.ok(result.endsWith("---\r\nBody.\r\n"));
      assert.ok(result.includes(keep));
      const parsed = load(result.split("---\r\n")[1], { schema: JSON_SCHEMA });
      assert.equal(parsed.création, before);
      assert.notEqual(parsed.modification, before);
      assert.equal(parsed.priority, 2);
      assert.deepEqual(parsed.links, ["[[Synthetic note|Alias]]", "", null, []]);
      assert.equal(parsed.empty, "");
      assert.equal(parsed.originalEmpty, null);
      assert.deepEqual(Object.keys(parsed).slice(0, 5), ["création", "modification", "unknown", "priority", "originalEmpty"]);
    }
    assert.equal(await read(twin), bytes);
    const full = await start({ OBSIDIAN_RUNTIME_MODE: "headless-filesystem", MCP_WRITE_MODE: "full", MCP_VAULT_INSTRUCTIONS: "off" });
    const fullStatus = await call(full, "bases_rows_patch_status", { planRef: sealed.planRef });
    const revert = await call(full, "obsidian_operation_revert_plan", {
      path: a, operationRef: fullStatus.rows[0].revertOperationRef, idempotencyKey: "revert-row",
    });
    assert.equal((await call(full, "obsidian_operation_revert_apply", { planRef: revert.planRef, idempotencyKey: "revert-row" })).outcome, "committed");
    const restored = load((await read(a)).split("---\r\n")[1], { schema: JSON_SCHEMA });
    assert.equal(restored.priority, 1);
    assert.equal(restored.création, before);
    assert.notEqual(restored.modification, before, "A row revert must not restore an old managed timestamp");
    assert.ok(!Object.hasOwn(restored, "links"));

    const partialPlan = await plan(client, patch("partial", rows({ op: "set", key: "priority", value: 9 })));
    const partialChild = fork(new URL(import.meta.url), ["crash", partialPlan.planRef, "partial"],
      { env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    assert.deepEqual(await once(partialChild, "exit"), [87, null]);
    const concurrent = (await read(b)).replace("priority: 2", "priority: 12");
    await put(b, concurrent);
    const partial = await call(client, "bases_rows_patch_recover", { planRef: partialPlan.planRef, idempotencyKey: "partial" });
    assert.equal(partial.outcome, "partial");
    assert.deepEqual(partial.rows.map(row => row.status), ["committed", "conflict"]);
    assert.equal(await read(b), concurrent);
    assert.ok((await read(a)).includes("priority: 9"));
    console.log("PASS: native membership capture, headless Base row CAS, crash recovery, policy and YAML round trip");
  } finally {
    for (const client of clients) await client.close().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
