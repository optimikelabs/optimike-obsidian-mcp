// Replay the synthetic review corpus captured with native Obsidian and Operon.
import "./test-support/isolated-state.mjs";
import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { operonScheduleProbe } from "./native-oracle/operon-scheduling.mjs";

const args = process.argv.slice(2);
const extras = args.includes("--extras");
const capturePath = args.find(arg => !arg.startsWith("--"));
const extraZone = args.find(arg => arg.startsWith("--zone="))?.split("=")[1];
const capture = capturePath ? JSON.parse(await readFile(capturePath, "utf8")) : undefined;
const zone = capture?.operon.timeZone ?? extraZone ?? "Europe/Paris";
const corpus = operonScheduleProbe(zone, 265);
const instant = Date.parse(corpus.operon.instant);
const root = await mkdtemp(path.join(os.tmpdir(), "review-265-"));
const vault = path.join(root, "vault");
const state = path.join(root, "state");
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const journalModule = new URL("../dist/services/operations/obsidianNoteReplaceJournal.js", import.meta.url).href;
const logsParent = fileURLToPath(new URL("../logs/", import.meta.url));
await mkdir(logsParent, { recursive: true });
const logs = await mkdtemp(path.join(logsParent, "review-265-"));
const clients = [];
let failures = 0;

const pipelines = capture?.operon.pipelines ?? [{ id: "project", name: "Project", statuses: [
  { id: "st_brain", label: "Brainstorming", isScheduledTarget: false },
  { id: "st_planned", label: "Planned", isScheduledTarget: true },
  { id: "st_done", label: "Finished", isFinished: true },
  { id: "st_dropped", label: "Dropped", isCancelled: true }] }];

async function start(options = {}) {
  const client = new Client({ name: "review-265", version: "1" });
  let bootstrap = `Date.now = () => ${instant};\n`;
  if (options.crash) bootstrap += `
    import { ObsidianNoteReplaceJournal } from ${JSON.stringify(journalModule)};
    const record = ObsidianNoteReplaceJournal.prototype.recordEffectAttempt;
    ObsidianNoteReplaceJournal.prototype.recordEffectAttempt = function (...args) { record.apply(this, args); process.exit(91); };`;
  const startup = path.join(root, `preload-${clients.length}.mjs`);
  await writeFile(startup, bootstrap);
  const vaultZone = options.vaultZone === undefined ? zone : options.vaultZone;
  const env = { ...isolatedStateEnv(), PATH: process.env.PATH, OBSIDIAN_VAULT: vault, OBSIDIAN_RUNTIME_MODE: "headless-filesystem",
    OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(state, "cache.sqlite"),
    MCP_HEADLESS_GOVERNED_JOURNAL_PATH: path.join(state, "governed.sqlite"),
    OBSIDIAN_ENABLE_CACHE: "true", OBSIDIAN_BASE_URL: "http://127.0.0.1:9", OBSIDIAN_API_KEY: "",
    MCP_TRANSPORT_TYPE: "stdio", MCP_TOOL_PROFILE: "full", MCP_WRITE_MODE: "full",
    OPERON_MUTATIONS_ENABLED: "true", MCP_VAULT_INSTRUCTIONS: "off", MCP_LOG_LEVEL: "error", LOGS_DIR: logs,
    SEMANTIC_SEARCH_PREWARM: "false", TZ: options.processTz ?? zone, MCP_HEADLESS_ALLOW_TRANSIENT_ABSENCE: "true" };
  if (vaultZone) env.OPTIMIKE_VAULT_TIMEZONE = vaultZone;
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ["--import", pathToFileURL(startup).href, entry], cwd: root, env, stderr: "pipe" });
  clients.push({ transport });
  await client.connect(transport);
  return client;
}

async function tool(client, name, input = {}) {
  // Clés d'idempotence : préfixe et caractères sûrs pour satisfaire le schéma public.
  if (typeof input.idempotencyKey === "string") input = { ...input, idempotencyKey: "review265-" + input.idempotencyKey.replace(/[^A-Za-z0-9_-]/gu, "-") };
  const result = await client.callTool({ name, arguments: input });
  const payload = JSON.parse(result.content[0].text);
  return { error: Boolean(result.isError), payload, code: payload.error?.code, reason: payload.error?.details?.reasonCode,
    message: payload.error?.message };
}
const read = relative => readFile(path.join(vault, relative), "utf8");
const getTask = async (client, operonId) => (await tool(client, "operon_get_task", { operonId, forceRefresh: true })).payload.task;
const check = (label, ok, detail = "") => { if (!ok) failures++; console.log((ok ? "PASS " : "FAIL ") + label + (detail ? " — " + detail : "")); };

async function setupVault(files, filters = []) {
  for (const [relative, content] of Object.entries({
    ...files,
    ".obsidian/community-plugins.json": JSON.stringify(["frontmatter-date-manager", "operon"]),
    // Même réglage que test-operon-headless-writes.mjs : le plugin de dates ignore toutes les notes du corpus.
    ".obsidian/plugins/frontmatter-date-manager/data.json": JSON.stringify({
      headerCreated: "creation", headerUpdated: "modification", enableAutoUpdate: true,
      enableCreateTime: false, enableModifiedTime: true, enableLastViewed: false,
      enableNumberProperties: false, dateFormat: "yyyy-MM-dd'T'HH:mm:ss", timezone: zone,
      filterRules: Object.keys(files).join(String.fromCharCode(10)), countUpdatesEnabled: false, postUpdateCommand: "",
      inversionFixStrategy: "disabled", minSecondsBetweenSaves: 5, hashTrackingMode: "both" }),
    ".obsidian/plugins/operon/manifest.json": JSON.stringify({ version: "4.6.0" }),
    ".obsidian/plugins/operon/data.json": JSON.stringify({ schemaVersion: 3, taxonomy: {
      pipelines: { defaultPipelineName: capture?.operon.defaultPipelineName ?? "Project", pipelines },
      priorities: { priorities: capture?.operon.priorities ?? [{ id: "pc", label: "C" }], defaultPriority: capture?.operon.defaultPriority ?? "pc" } },
      views: { filters: { filterIds: filters.map(row => row.id),
        itemsById: Object.fromEntries(filters.map(row => [row.id, { name: row.id, matchLogic: "all", ...row }])) } } }),
  })) {
    const target = path.join(vault, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await mkdir(state, { recursive: true });
}

function request(scenario, row, key, dryRun) {
  const base = { operonId: row.operonId, expectedRevision: row.revision, idempotencyKey: key, dryRun };
  if (scenario.operation === "transition") return ["operon_transition_task", { ...base, status: "Project." + scenario.status }];
  const { description, tags, ...fields } = scenario.fields ?? {};
  const patch = { ...(description ? { description } : {}), ...(tags ? { tags } : {}),
    ...(Object.keys(fields).length ? { fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v === null ? "" : String(v)])) } : {}) };
  return ["operon_update_task", { ...base, patch }];
}

const storedUnsupported = "operon_filesystem_stored_schedule_unsupported";
const expectedRefusals = new Map([
  ["r-crlf-time", "operon_filesystem_live_required"],
  ["r-crlf-desc", "operon_filesystem_live_required"],
  ["r-24h", "operon_filesystem_invalid_datetime"],
  ...["r-one-digit-stored", "r-bad-start-end-desc", "r-bad-start-set-end",
    "r-24-start-end-desc", "r-sec60-start-est", "r-file-bad-start-end"].map(name => [name, storedUnsupported]),
]);

async function replay() {
  if (!capture || capture.corpusDigest !== corpus.corpusDigest) throw new Error("Review corpus digest mismatch.");
  await setupVault(corpus.files, corpus.operon.filters);
  const client = await start();
  const comparable = new Set(["blank01"]);
  for (const [index, scenario] of corpus.operon.cases.entries()) {
    const native = capture.operon.cases[index];
    const before = await read(scenario.path);
    if (native.name !== scenario.name || native.before !== before) throw new Error("Corpus mismatch " + scenario.name);
    const row = await getTask(client, scenario.id);
    const [name, dry] = request(scenario, row, "dry-" + scenario.name, true);
    const preview = await tool(client, name, dry);
    const dryBytes = await read(scenario.path);
    const [, apply] = request(scenario, row, "apply-" + scenario.name, false);
    const result = await tool(client, name, apply);
    const after = await read(scenario.path);
    const reason = expectedRefusals.get(scenario.name);
    if (reason) {
      const code = reason === "operon_filesystem_invalid_datetime" ? "VALIDATION_ERROR" : "SERVICE_UNAVAILABLE";
      check(scenario.name + " refuses preview and apply before changing bytes",
        preview.error && result.error && preview.code === code && result.code === code &&
        preview.reason === reason && result.reason === reason && dryBytes === before && after === before,
        preview.code + "/" + preview.reason + " | " + result.code + "/" + result.reason);
    } else {
      const same = !preview.error && !result.error && native.outcome === "committed" && dryBytes === before && after === native.after;
      check(scenario.name + " matches native bytes", same);
      comparable.add(row.operonId);
    }
  }

  for (const [index, native] of capture.operon.creates.entries()) {
    const spec = corpus.operon.creates[index];
    const filePath = "Create-" + spec.id + ".md";
    const before = await read(filePath);
    const status = spec.status && pipelines[0].statuses.find(row => row.label === spec.status);
    const fields = Object.fromEntries(spec.fields.map(field => [field.field, String(field.value)]));
    const creation = { source: "inline", targetPath: filePath, description: spec.description ?? "Created slot", tags: [],
      ...(status ? { statusId: status.id } : {}), fields };
    const preview = await tool(client, "operon_create_task", { dryRun: true, idempotencyKey: "preview-" + spec.id, task: creation });
    const dryBytes = await read(filePath);
    const result = await tool(client, "operon_create_task", { dryRun: false, idempotencyKey: "create-" + spec.id, task: creation });
    const id = result.payload.after?.operonId;
    const expected = native.after?.replace(/\{\{operonId:: crea\d{3}\}\}/u, "{{operonId:: " + id + "}}");
    check("create " + spec.id + " matches native bytes",
      !preview.error && !result.error && dryBytes === before && Boolean(id) && await read(filePath) === expected);
  }

  for (const [index, native] of capture.operon.filters.entries()) {
    const spec = corpus.operon.filters[index];
    const result = await tool(client, "operon_query_saved_filter", { filterSetId: spec.id, limit: 100 });
    if (spec.id !== "end-desc") {
      check("filter " + spec.id + " refuses noncanonical starts", result.error && result.reason === storedUnsupported);
      const good = corpus.operon.cases.find(row => row.name === "r-start-end-desc");
      const scoped = await tool(client, "operon_query_saved_filter", { filterSetId: spec.id, scopePath: good.path, limit: 50 });
      check("filter " + spec.id + " still works on a clean scoped task",
        !scoped.error && JSON.stringify(scoped.payload.tasks.map(row => row.operonId)) === JSON.stringify(native.ids.filter(id => id === good.id)));
      continue;
    }
    const expected = native.ids.filter(id => comparable.has(id));
    const tasks = (result.payload.tasks ?? []).filter(row => comparable.has(row.operonId));
    const values = new Map(tasks.map(row => [row.operonId, row.fields.datetimeEnd ?? ""]));
    function groups(ids) {
      const out = [];
      for (const id of ids) {
        const value = values.get(id);
        if (out.at(-1)?.value !== value || !out.length) out.push({ value, ids: [] });
        out.at(-1).ids.push(id);
      }
      return out.map(group => [group.value, group.ids.sort()]);
    }
    check("end-only sort matches native on unchanged or byte-identical tasks",
      !result.error && JSON.stringify(groups(tasks.map(row => row.operonId))) === JSON.stringify(groups(expected)));
  }
}

async function runExtras() {
  const line = (id, extra = "") => "# Fixture\n\n- [ ] Fixture {{operonId:: " + id + "}} {{status:: Project.Planned}}" + extra + "\n";
  const slot = " {{dateScheduled:: 2026-03-29}} {{datetimeStart:: 2026-03-29T01:30:00}} {{datetimeEnd:: 2026-03-29T04:30:00}} {{estimate:: 7200}}";
  const files = { "Race.md": line("race001", slot), "Crash.md": line("crash01", slot), "NoTZ.md": line("notz001", slot),
    "Plain.md": line("plain01"), "Filter.md": line("filt001", slot),
    "Bad end.md": line("badend1", " {{datetimeEnd:: 2026-03-29T09:00:60}}"),
    "Bad estimate.md": line("badest1", " {{estimate:: 3.5}}") };
  const filters = [
    { id: "is-today", conditions: [{ field: "datetimeStart", fieldType: "datetime", operator: "isToday" }], sorts: [] },
    { id: "date-type", conditions: [{ field: "datetimeStart", fieldType: "date", operator: "dateIs", value: "2026-03-29" }], sorts: [] },
  ];
  const endFilter = { id: "end-any", conditions: [], sorts: [],
    rootGroup: { logic: "all", children: [{ field: "datetimeEnd", fieldType: "datetime", operator: "hasAnyValue" }] } };
  await setupVault(files, [...filters, endFilter]);
  const a = await start();
  const b = await start();
  // A missing vault zone cannot authorize a write.
  const noTz = await start({ vaultZone: "" });
  const notzRow = await getTask(noTz, "notz001");
  const refused = await tool(noTz, "operon_update_task", { operonId: "notz001", expectedRevision: notzRow.revision,
    idempotencyKey: "notz", dryRun: false, patch: { fields: { estimate: "3600" } } });
  check("missing OPTIMIKE_VAULT_TIMEZONE refuses timed update (" + refused.code + "/" + refused.reason + ")",
    refused.error && Boolean(refused.reason) && await read("NoTZ.md") === files["NoTZ.md"], refused.message);
  const plain = await getTask(noTz, "plain01");
  const plainOk = await tool(noTz, "operon_update_task", { operonId: "plain01", expectedRevision: plain.revision,
    idempotencyKey: "plain", dryRun: false, patch: { description: "Renamed" } });
  check("missing vault time zone: untimed update refused explicitly too, bytes unchanged (" + plainOk.code + "/" + plainOk.reason + ")",
    plainOk.error && Boolean(plainOk.reason) && await read("Plain.md") === files["Plain.md"]);

  // Both concurrent writers start from the same revision.
  const race = await getTask(a, "race001");
  const [first, second] = await Promise.all([
    tool(a, "operon_update_task", { operonId: "race001", expectedRevision: race.revision, idempotencyKey: "race-a", dryRun: false,
      patch: { fields: { datetimeStart: "2026-03-29T08:00:00" } } }),
    tool(b, "operon_update_task", { operonId: "race001", expectedRevision: race.revision, idempotencyKey: "race-b", dryRun: false,
      patch: { fields: { estimate: "600" } } }),
  ]);
  const outcomes = [first, second];
  const winners = outcomes.filter(row => !row.error);
  const losers = outcomes.filter(row => row.error && row.code === "CONFLICT");
  const raceBytes = await read("Race.md");
  const stamp = zone === "UTC" ? "03:05:06" : "05:05:06";
  const expectA = line("race001", " {{dateScheduled:: 2026-03-29}} {{datetimeStart:: 2026-03-29T08:00:00}} {{datetimeEnd:: 2026-03-29T10:00:00}} {{estimate:: 7200}} {{datetimeModified:: 2026-03-29T" + stamp + "}}");
  const expectB = line("race001", " {{dateScheduled:: 2026-03-29}} {{datetimeStart:: 2026-03-29T01:30:00}} {{datetimeEnd:: 2026-03-29T01:40:00}} {{estimate:: 600}} {{datetimeModified:: 2026-03-29T" + stamp + "}}");
  check("concurrent timed updates: one applied, one CONFLICT", winners.length === 1 && losers.length === 1,
    outcomes.map(row => row.error ? row.code + "/" + row.reason : row.payload.status).join(" ; "));
  check("concurrent timed updates leave exactly the winner's bytes", raceBytes === expectA || raceBytes === expectB, JSON.stringify(raceBytes));
  // Retry using the new revision.
  const loserKey = first.error ? "race-a2" : "race-b2";
  const fresh = await getTask(a, "race001");
  const retry = await tool(a, "operon_update_task", { operonId: "race001", expectedRevision: fresh.revision, idempotencyKey: loserKey, dryRun: false,
    patch: { fields: first.error ? { datetimeStart: "2026-03-29T08:00:00" } : { estimate: "600" } } });
  check("retry after CONFLICT with fresh revision applies", !retry.error, retry.error ? retry.code + "/" + retry.reason : "");
  const stale = await tool(a, "operon_update_task", { operonId: "race001", expectedRevision: race.revision, idempotencyKey: "race-stale", dryRun: false,
    patch: { fields: { estimate: "900" } } });
  check("stale revision is refused (" + stale.code + "/" + stale.reason + ")", stale.error && stale.code === "CONFLICT");

  // Change the vault zone after the effect attempt is recorded.
  const crash = await start({ crash: true });
  const crashRow = await getTask(crash, "crash01");
  const crashInput = { operonId: "crash01", expectedRevision: crashRow.revision, idempotencyKey: "crash-apply", dryRun: false,
    patch: { fields: { datetimeStart: "2026-03-29T09:00:00" } } };
  try { await tool(crash, "operon_update_task", crashInput); } catch { /* le processus s'arrête volontairement */ }
  check("interrupted timed write left bytes unchanged", await read("Crash.md") === files["Crash.md"]);
  const changedZone = zone === "UTC" ? "Europe/Paris" : "UTC";
  const mismatch = await start({ vaultZone: changedZone, processTz: changedZone });
  const mismatchPending = (await tool(mismatch, "operon_list_pending_recoveries")).payload.recoveries ?? [];
  const mismatchRef = mismatchPending.find(row => row.mutationKind === "operon_update_task");
  if (mismatchRef) {
    const refusedRecovery = await tool(mismatch, "operon_recover_mutation", { recoveryRef: mismatchRef.recoveryRef, idempotencyKey: "recover-mismatch", recovery: { kind: "developer-api" } });
    check("recovery with vault/date-manager zone mismatch refused (" + refusedRecovery.code + "/" + refusedRecovery.reason + ")",
      refusedRecovery.error && await read("Crash.md") === files["Crash.md"]);
  }
  // Align the date manager with the new vault zone. The original plan still cannot be replayed.
  const datePath = path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json");
  await writeFile(datePath, JSON.stringify({ ...JSON.parse(await readFile(datePath, "utf8")), timezone: changedZone }));
  const otherZone = await start({ vaultZone: changedZone, processTz: changedZone });
  const pending = (await tool(otherZone, "operon_list_pending_recoveries")).payload.recoveries ?? [];
  const ref = pending.find(row => row.mutationKind === "operon_update_task");
  check("pending recovery listed", Boolean(ref));
  if (ref) {
    const recovery = { recoveryRef: ref.recoveryRef, idempotencyKey: "recover-other-zone", recovery: { kind: "developer-api" } };
    const changed = await tool(otherZone, "operon_recover_mutation", recovery);
    check("recovery under another vault time zone is refused (" + changed.code + "/" + changed.reason + ")",
      changed.error && changed.code === "CONFLICT" && await read("Crash.md") === files["Crash.md"], changed.message);
  }

  // Unsupported filter semantics must be visible to callers.
  for (const filter of filters) {
    const result = await tool(a, "operon_query_saved_filter", { filterSetId: filter.id, limit: 10 });
    const explicit = result.error ? (result.code + "/" + result.reason) : (result.payload.ok === false ? JSON.stringify(result.payload).slice(0, 160) : "accepted");
    check("filter " + filter.id + " refused explicitly (" + explicit + ")", result.error && result.reason === "operon_filesystem_filter_unsupported", explicit);
  }

  const malformedEnd = await tool(a, "operon_query_saved_filter", { filterSetId: endFilter.id, limit: 10 });
  check("a nested end condition refuses a stored malformed end", malformedEnd.error && malformedEnd.reason === storedUnsupported);
  for (const [id, file, fields] of [
    ["badend1", "Bad end.md", { datetimeEnd: "" }],
    ["badest1", "Bad estimate.md", { estimate: "600" }],
  ]) {
    const row = await getTask(a, id);
    const result = await tool(a, "operon_update_task", { operonId: id, expectedRevision: row.revision,
      idempotencyKey: "stored-" + id, dryRun: false, patch: { fields } });
    check("a patch cannot overwrite the unsupported stored value " + id,
      result.error && result.reason === storedUnsupported && await read(file) === files[file]);
  }

  // Each invalid value has a stable public reason and leaves the note untouched.
  const filterRow = await getTask(a, "filt001");
  for (const [label, fields] of [["24:00", { datetimeStart: "2026-03-29T24:00:00" }], ["one-digit hour", { datetimeStart: "2026-03-29T9:00:00" }],
    ["offset", { datetimeStart: "2026-03-29T09:00:00+01:00" }], ["12h", { datetimeStart: "2026-03-29T09:00 PM" }],
    ["milliseconds", { datetimeStart: "2026-03-29T09:00:00.000" }], ["zero estimate", { estimate: "0" }], ["decimal estimate", { estimate: "7200.5" }],
    ["Feb 30", { datetimeStart: "2026-02-30T09:00:00" }]]) {
    const result = await tool(a, "operon_update_task", { operonId: "filt001", expectedRevision: filterRow.revision,
      idempotencyKey: "invalid-" + label, dryRun: false, patch: { fields } });
    check("invalid " + label + " refused (" + result.code + "/" + result.reason + ")", result.error && result.code === "VALIDATION_ERROR" &&
        result.reason === (fields.estimate ? "operon_filesystem_invalid_estimate" : "operon_filesystem_invalid_datetime") &&
        await read("Filter.md") === files["Filter.md"]);
  }
}

try {
  if (extras) await runExtras();
  else await replay();
} finally {
  await Promise.allSettled(clients.map(({ transport }) => transport.close()));
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  await rm(logs, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
console.log(failures ? failures + " check(s) failed." : "All checks passed.");
process.exitCode = failures ? 1 : 0;
