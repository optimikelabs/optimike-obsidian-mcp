import { syntheticSyncHeartbeat } from "./test-support/synthetic-sync-heartbeat.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { load, JSON_SCHEMA } from "js-yaml";
import { compileHeadlessBaseSelection, selectHeadlessBaseRows } from "../dist/services/headlessBaseRowFilter.js";
import inferredSelection from "./fixtures/base-row-inferred-selection.json" with { type: "json" };
import reducedSelections from "./fixtures/base-row-selector-reduced.json" with { type: "json" };

const [command, ref, key] = process.argv.slice(2);
if (command === "crash" || command === "diverge") {
  const { createGovernedNoteReplaceRuntime } = await import("../dist/mcp-server/tools/governedNoteReplaceTools/runtime.js");
  const runtime = createGovernedNoteReplaceRuntime(undefined);
  const apply = runtime.apply.bind(runtime);
  let writes = 0;
  runtime.apply = async (...args) => {
    if (command === "diverge" && writes++ === 1) {
      const id = runtime.inspect(args[0]).operationId;
      const journal = runtime.journal;
      const row = journal.get(id);
      const applying = journal.transition(id, ["planned"], "applying");
      const target = path.join(process.env.OBSIDIAN_VAULT, row.path);
      const original = await readFile(target, "utf8");
      const displaced = original.replace("Body.", "Displaced concurrent body.");
      const visible = original.replace("Body.", "Visible concurrent body.");
      const proof = content => ({ sha256: createHash("sha256").update(content).digest("hex"), bytesBase64: Buffer.from(content).toString("base64") });
      journal.recordFilesystemStage(id, applying.executionOwner.attemptId, "synthetic-identity", row.afterSha256, row.nextContent, "exchange");
      await writeFile(target, visible);
      journal.recordFilesystemDivergence(id, proof(visible), proof(displaced), "restore-displaced");
      journal.confirmFilesystemWitnessCleanup(id);
      return runtime.status(args[0]);
    }
    if (command === "diverge") return apply(...args);
    assert.equal((await apply(...args)).outcome, "committed");
    process.exit(87);
  };
  const outcome = await runtime.headlessBaseRows.apply(ref, key);
  assert.equal(command, "diverge", "The crash must interrupt the batch after its first committed row");
  assert.equal(outcome.outcome, "partial");
  runtime.close();
} else {
  const { isolatedStateEnv } = await import("./test-support/isolated-state.mjs");
  await integration(isolatedStateEnv);
}

async function integration(isolatedStateEnv) {
  const root = await mkdtemp(path.join(os.tmpdir(), "optimike-base-row-patch-"));
  const vault = path.join(root, "vault");
  const { paths: expectedPaths, excluded } = inferredSelection;
  const [a, b] = expectedPaths;
  const [twin] = excluded;
  const baseId = "Rows.base";
  // Synthetic inferred membership, independent of any claim about Desktop.
  const base = JSON.stringify(inferredSelection.base);
  const select = compileHeadlessBaseSelection(base, "Main");
  assert.deepEqual([...expectedPaths, ...excluded].filter(select), expectedPaths);
  assert.throws(() => compileHeadlessBaseSelection(JSON.stringify({ filters: 'file.name == "Source"',
    views: [{ type: "table", name: "Main" }] }), "Main"), error => error.details?.feature === "file_name_semantics");
  const table = { type: "table", name: "Main" };
  const selector = filters => compileHeadlessBaseSelection(JSON.stringify({ filters, views: [table] }), "Main");
  const desktopRequired = error => error.details?.reasonCode === "base_row_selection_requires_desktop";
  const nfc = "Écrits", nfd = nfc.normalize("NFD");
  const nonNfcLiteral = error => desktopRequired(error) && error.details.feature === "non_nfc_path_literal";
  const nfdPath = nfd + "/Sample.md";
  const nfcPath = nfc + "/Sample.md";
  for (const operator of ["==", "!="]) {
    assert.throws(() => selector("file.path " + operator + " " + JSON.stringify(nfdPath)), nonNfcLiteral);
  }
  assert.throws(() => selector({ not: [{ or: ["file.inFolder(" + JSON.stringify(nfd) + ")", 'file.ext == "md"'] }] }),
    nonNfcLiteral);
  assert.equal(selector("file.path == " + JSON.stringify(nfcPath))(nfdPath), true);
  assert.equal(selector("file.path != " + JSON.stringify(nfcPath))(nfdPath), false);
  assert.equal(selector({ not: [{ or: ['file.inFolder("Écrits")', 'file.ext == "md"'] }] })(nfdPath), false);
  assert.throws(() => selector('file.inFolder("Fi\txture")'), desktopRequired);
  const normalizationCollision = error => error.details?.reasonCode === "path_normalization_collision";
  const candidates = [`${nfc}/Sample.md`, `${nfd}/Sample.md`, "Distinct.md"];
  const yaml = filters => JSON.stringify({ filters, views: [table] });
  assert.throws(() => selectHeadlessBaseRows(yaml('file.ext == "md"'), "Main", candidates), normalizationCollision);
  assert.throws(() => selectHeadlessBaseRows(yaml(`file.path == "${candidates[0]}"`), "Main", candidates), normalizationCollision);
  assert.deepEqual(selectHeadlessBaseRows(yaml('file.path == "Distinct.md"'), "Main", candidates), ["Distinct.md"]);
  const spaced = "Unicode/Résumé NFC.md";
  const noBreak = spaced.replace("é NFC", "é\u00a0NFC");
  assert.equal(selector("file.path == " + JSON.stringify(noBreak))(noBreak), false);
  assert.deepEqual(selectHeadlessBaseRows(yaml("file.path == " + JSON.stringify(spaced)), "Main", [noBreak]), [spaced]);
  assert.throws(() => selectHeadlessBaseRows(yaml("file.path == " + JSON.stringify(spaced)), "Main", [noBreak, spaced]), normalizationCollision);
  assert.deepEqual(selectHeadlessBaseRows(yaml('file.inFolder("Other")'), "Main", [noBreak, "Other/Item.md"]), ["Other/Item.md"]);
  // These are reduced synthetic captures from the two differential fuzz seeds.
  for (const { id, seed, yaml, view, candidates, expected } of reducedSelections.cases) {
    const selectRows = () => selectHeadlessBaseRows(yaml, view, candidates).sort();
    const label = "Reduced selector case " + seed + "/" + id;
    assert.deepEqual(selectRows(), expected, label);
  }
  const negative = yaml({ not: ['file.inFolder("Elsewhere")'] });
  assert.deepEqual(selectHeadlessBaseRows(negative, "Main", [nfdPath, ".Hidden.md", "Public/.cache/Non\u00a0breaking.md"]),
    [nfcPath], "Negation cannot admit hidden files or ancestors, and visible results use the shared NFC identity");

  const bytes = "\uFEFF---\r\ncréation: 2001-01-01T00:00:00\r\nmodification: 2001-01-01T00:00:00\r\nunknown: { color: blue }\r\npriority: 1\r\noriginalEmpty:\r\n---\r\nBody.\r\n";
  const before = "2001-01-01T00:00:00";
  const keep = "unknown: { color: blue }\r\n";
  const env = {
    ...isolatedStateEnv(),
    OBSIDIAN_RUNTIME_MODE: "headless-guarded",
    OBSIDIAN_VAULT: vault,
    OBSIDIAN_SYNC_HEARTBEAT_FILE: path.join(root, "heartbeat.json"),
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
    await syntheticSyncHeartbeat(vault, env.OBSIDIAN_SYNC_HEARTBEAT_FILE);
    const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], env: { ...env, ...overrides } });
    const client = new Client({ name: "synthetic-base-rows-test", version: "1" });
    clients.add(client);
    await client.connect(transport);
    return client;
  }
  async function call(client, name, args, isError = false) {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(res.isError), isError, JSON.stringify(res));
    const payload = JSON.parse(res.content[0].text);
    const source = isError ? "unknown" : name.endsWith("_status") ? "operation-journal" : "filesystem";
    assert.equal(payload.provenance?.source, source, name);
    for (const key of ["upstreamSync", "lastSuccessfulPullAt", "lagSecondsUpperBound", "evidenceSource"]) {
      assert.ok(Object.hasOwn(payload.provenance, key), `${name} ${key}`);
    }
    return payload;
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
    const spelling = `Data/Links/A/${nfc}.md`;
    const alternate = `Data/Links/A/${nfd}.md`;
    const identityClient = await start({ OBSIDIAN_RUNTIME_MODE: "headless-filesystem", MCP_VAULT_INSTRUCTIONS: "off" });
    await put(baseId, yaml('file.ext == "md"'));
    await put(spelling, bytes);
    const primary = [{ ...rows()[0], path: spelling }];
    const beforeCollision = await plan(identityClient, patch("before-collision", primary));
    await put(alternate, bytes.replace("Body.", "Alternate body."));
    for (const input of [primary, [{ ...primary[0], path: alternate }], [...primary, { ...primary[0], path: alternate }]]) {
      const rejected = await plan(identityClient, patch("collision", input), true);
      assert.equal(rejected.error.details.reasonCode, "path_normalization_collision");
    }
    const rejectedApply = await apply(identityClient, beforeCollision, "before-collision", true);
    assert.equal(rejectedApply.error.details.reasonCode, "path_normalization_collision");
    assert.equal(await read(spelling), bytes);
    assert.equal(await read(alternate), bytes.replace("Body.", "Alternate body."));
    const ancestor = `${nfc}/Nested.md`, alternateAncestor = `${nfd}/Nested.md`;
    await put(ancestor, bytes);
    await put(alternateAncestor, bytes);
    assert.equal((await plan(identityClient, patch("ancestor-collision", [{ ...primary[0], path: ancestor }]), true))
      .error.details.reasonCode, "path_normalization_collision");
    for (const relative of [spelling, alternate, `${nfc}`, `${nfd}`]) {
      await rm(path.join(vault, relative), { recursive: !relative.endsWith(".md") });
    }

    // A canonical path from a read selects and edits the sole NFD file.
    // A literal written in NFD stays outside the supported filter language.
    await put(alternate, bytes);
    await put(baseId, yaml("file.path == " + JSON.stringify(alternate)));
    assert.equal((await plan(identityClient, patch("nfd-literal", primary), true))
      .error.details.reasonCode, "base_row_selection_requires_desktop");
    await put(baseId, yaml("file.path == " + JSON.stringify(spelling)));
    const alias = await plan(identityClient, patch("alias-row", [{ ...primary[0], path: "/" + spelling }]));
    const appliedAlias = await apply(identityClient, alias, "alias-row");
    assert.equal(appliedAlias.outcome, "committed");
    assert.equal(appliedAlias.rows[0].path, spelling);
    const written = await read(alternate);
    assert.match(written, /priority: 2/u);
    await assert.rejects(read(spelling), { code: "ENOENT" });
    const revertArgs = { path: spelling, operationRef: appliedAlias.rows[0].revertOperationRef };
    const aliasRevert = await call(identityClient, "obsidian_operation_revert_plan", { ...revertArgs, idempotencyKey: "alias-revert" });
    await put(spelling, bytes);
    const refusedRevert = await call(identityClient, "obsidian_operation_revert_plan", {
      ...revertArgs, idempotencyKey: "colliding-revert",
    }, true);
    assert.equal(refusedRevert.error.details.reasonCode, "path_normalization_collision");
    const lateRevert = await call(identityClient, "obsidian_operation_revert_apply", {
      planRef: aliasRevert.planRef, idempotencyKey: "alias-revert",
    });
    assert.equal(lateRevert.outcome, "conflict");
    assert.equal(lateRevert.postflight.reason, "path_normalization_collision");
    assert.equal(await read(alternate), written);
    assert.equal(await read(spelling), bytes);
    await rm(path.join(vault, spelling));
    await rm(path.join(vault, alternate));

    // Both spellings now share the vault identity. Refuse before writing either file.
    await put(baseId, yaml("file.path == " + JSON.stringify(spaced)));
    await put(spaced, bytes);
    const spaceRow = [{ ...primary[0], path: spaced }];
    const plannedSpace = await plan(identityClient, patch("before-nbsp", spaceRow));
    await put(noBreak, bytes);
    const blockedSpace = await apply(identityClient, plannedSpace, "before-nbsp", true);
    assert.equal(blockedSpace.error.details.reasonCode, "path_normalization_collision");
    for (const target of [spaced, noBreak]) {
      const blocked = await plan(identityClient, patch("after-nbsp", [{ ...spaceRow[0], path: target }]), true);
      assert.equal(blocked.error.details.reasonCode, "path_normalization_collision");
      assert.equal(await read(target), bytes);
    }
    for (const target of [spaced, noBreak]) await rm(path.join(vault, target));
    await identityClient.close();
    clients.delete(identityClient);
    await put(baseId, base);
    for (const input of [patch("zero", []), patch("oversize", Array(17).fill(rows()[0])), { ...patch("missing-view"), view: undefined }]) {
      const invalid = await plan(client, input, true);
      assert.equal(invalid.error.code, "VALIDATION_ERROR");
      assert.equal(invalid.error.details.reasonCode, "invalid_tool_arguments");
      assert.ok(invalid.error.details.validationIssues.length);
    }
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
    for (const unsafeBase of [
      `defaults: &selection {filters: 'file.inFolder("Restricted")'}\n<<: *selection\nviews: [{type: table, name: Main}]\n`,
      `views:\n  - &selection {type: table, name: Restricted, filters: 'file.inFolder("Restricted")'}\n  - {<<: *selection, type: table, name: Main}\n`,
      `filters: &selector 'file.inFolder("Restricted")'\nviews: [{type: table, name: Main, filters: *selector}]\n`,
    ]) {
      await put(baseId, unsafeBase);
      assert.equal((await plan(client, patch("unsafe-structure"), true)).error.details.reasonCode, "base_row_selection_requires_desktop");
    }
    if (process.platform === "linux") {
      const noncanonical = `${nfd}/Sample.md`;
      await put(noncanonical, bytes);
      await put(baseId, JSON.stringify({ filters: { not: ['file.inFolder("Écrits")'] }, views: [table] }));
      const nfdPlan = await plan(client, patch("nfd-on-disk", [{ ...rows()[0], path: noncanonical }]), true);
      assert.equal(nfdPlan.error.details.reasonCode, "base_row_not_selected",
        "An NFC folder under not excludes its unique decomposed spelling");
      assert.equal(await read(noncanonical), bytes);
    }
    await put(baseId, base);
    await put(b, "No frontmatter.\n");
    const retry = patch("replan", rows({ op: "set", key: "note.priority", value: 2 }));
    await plan(client, retry, true);
    await put(a, bytes.replace("priority: 1", "priority: 3"));
    await put(b, bytes);
    const replanned = await plan(client, retry);
    assert.equal((await apply(client, replanned, "replan")).outcome, "committed");
    assert.match(await read(a), /^priority: 2\r?$/mu);
    assert.doesNotMatch(await read(a), /^note\.priority:/mu);
    for (const key of ["file.path", "formula.score"]) {
      assert.equal((await plan(client, patch("virtual", rows({ op: "set", key, value: "refused" })), true)).error.code, "FORBIDDEN");
    }
    await put(a, bytes);
    await put(b, bytes);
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
    assert.deepEqual(sealed.rows.map(row => row.path), expectedPaths);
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
    const stuck = await plan(full, patch("divergence", rows({ op: "set", key: "priority", value: 10 })));
    const diverging = fork(new URL(import.meta.url), ["diverge", stuck.planRef, "divergence"],
      { env: { ...env, OBSIDIAN_RUNTIME_MODE: "headless-filesystem", MCP_WRITE_MODE: "full" }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    assert.deepEqual(await once(diverging, "exit"), [0, null]);
    const operator = await call(full, "bases_rows_patch_status", { planRef: stuck.planRef });
    assert.equal(operator.outcome, "partial");
    assert.equal(operator.recoveryAllowed, false);
    assert.deepEqual(operator.rows.map(row => row.status), ["committed", "outcome_unknown"]);
    const pending = await full.callTool({ name: "obsidian_list_pending_operations", arguments: {} });
    assert.ok(!JSON.parse(pending.content[0].text).operations.some(row => row.planRef === stuck.planRef));
    const displaced = await call(full, "obsidian_operation_revert_plan", {
      path: b, operationRef: operator.rows[1].revertOperationRef, idempotencyKey: "restore-diverged-row",
    });
    assert.equal((await call(full, "obsidian_operation_revert_apply", { planRef: displaced.planRef,
      idempotencyKey: "restore-diverged-row" })).outcome, "committed");
    assert.match(await read(b), /Displaced concurrent body\./u);
    console.log("PASS: inferred synthetic selection, Base row CAS, crash and divergence recovery, policy and YAML round trip");
  } finally {
    for (const client of clients) await client.close().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
