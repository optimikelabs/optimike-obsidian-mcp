import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { compileToolProfileNames } from "../dist/mcp-server/toolProfiles.js";
import { OperonFilesystemMutationResultSchema, OperonFilesystemPendingRecoveriesSchema } from "../dist/services/operon/contract.js";
import native from "./fixtures/operon-4.6.0-native-write-bytes.json" with { type: "json" };
import { operonScheduleProbe, operonWorkflowProbe, operonBundleDigest } from "./native-oracle/operon-scheduling.mjs";
import { pinnedDigest } from "./native-oracle/corpus.mjs";

const fixturePath = process.argv[2];
const scheduleCapture = fixturePath ? JSON.parse(await readFile(fixturePath, "utf8")) : undefined;
const seed = process.argv[3] === undefined ? undefined : Number(process.argv[3]);
const workflowReplay = scheduleCapture?.corpus === "operon-workflows-v1";
const scheduleCorpus = scheduleCapture && (workflowReplay ? operonWorkflowProbe : operonScheduleProbe)(scheduleCapture.operon.timeZone, seed);

const root = await mkdtemp(path.join(os.tmpdir(), "operon-write-fixture-"));
const vault = path.join(root, "vault");
const before = native.inlineCompletion.before;
const initialFile = native.fileDueUpdate.before;
const timestamp = "2026-03-01T14:05:06";
const instant = Date.parse(scheduleCapture?.operon.instant ?? native.instant);
const day = timestamp.slice(0, 10);
const zone = scheduleCapture?.operon.timeZone ?? native.timeZone;
const textPath = "Synthetic\u00a0note.md";
const filePath = "Synthetic file task.md";
const racePath = "Race.md";
const interruptedPath = "Interrupted.md";
const changedAfterCrashPath = "Changed after crash.md";
const phonePath = "Phone.md";
const statuses = [
  { id: "work_open", label: "Open" }, { id: "work_active", label: "Active" },
  { id: "work_done", label: "Done", isFinished: true }, { id: "work_cancelled", label: "Cancelled", isCancelled: true },
];
const alternate = { id: "second", name: "Second", statuses: [
  { id: "second_inbox", label: "Inbox" }, { id: "second_done", label: "Done", isFinished: true },
  { id: "second_cancelled", label: "Abandoned", isCancelled: true },
] };
const beforeSources = new Map([
  [textPath, before],
  ["BOM.md", "\uFEFF" + before.replace("target1", "bom0001").replaceAll("\n", "\r\n")],
  [filePath, initialFile],
  ["File BOM.md", "\uFEFF" + initialFile.replace("file001", "bomfile")],
  ["Description.md", before.replace("target1", "descrip")],
  ["Tags.md", before.replace("target1", "tags001")],
  ["Timed inline.md", before.replace("target1", "timed02").replace(" {{datetimeCreated", " {{datetimeStart:: 2026-04-02T09:00}} {{datetimeCreated")],
  [racePath, before.replace("target1", "race001")],
  [phonePath, before.replace("target1", "phone01")],
  [interruptedPath, before.replace("target1", "crash01")],
  [changedAfterCrashPath, before.replace("target1", "crash02")],
  ["Changed settings.md", before.replace("target1", "crash03")],
  ["Changed pins.md", before.replace("target1", "crash04")],
  ["Related.md", before.replace("target1", "rel0001").replace(" {{datetimeCreated", " {{blocking:: target2}} {{datetimeCreated") +
    before.replace("target1", "target2")],
  ["Repeat.md", before.replace("target1", "repeat1").replace(" {{datetimeCreated", " {{repeat:: every week}} {{datetimeCreated")],
  ["Create.md", "# Fixture destination\n"],
  ["Protected.md", before.replace("target1", "gated01")],
]);
const setup = new Map([
  ...beforeSources,
  ["AGENTS.md", "Read this synthetic rule before changing the test note.\n"],
  [".obsidian/community-plugins.json", JSON.stringify(["frontmatter-date-manager", "operon"])],
  [".obsidian/plugins/frontmatter-date-manager/data.json", JSON.stringify({
    headerCreated: "creation", headerUpdated: "modification", enableAutoUpdate: true,
    enableCreateTime: false, enableModifiedTime: true, enableLastViewed: false,
    enableNumberProperties: false, dateFormat: "yyyy-MM-dd'T'HH:mm:ss", timezone: zone,
    filterRules: "Create.md\nBOM.md", countUpdatesEnabled: false, postUpdateCommand: "",
    inversionFixStrategy: "disabled", minSecondsBetweenSaves: 5, hashTrackingMode: "both",
  })],
  [".obsidian/plugins/operon/data.json", JSON.stringify({ schemaVersion: 3,
    taxonomy: { pipelines: { defaultPipelineName: "Work", pipelines: [{ id: "work", name: "Work", statuses }, alternate] },
      priorities: { defaultPriority: "p1", priorities: [{ id: "p1", label: "High" }] }, keyMappings: { system: [], custom: [] } },
  })],
  [".obsidian/plugins/operon/manifest.json", JSON.stringify({ version: "4.6.0" })],
]);
const state = path.join(root, "state");
const clients = [];
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const runtimeModule = new URL("../dist/mcp-server/tools/governedNoteReplaceTools/runtime.js", import.meta.url).href;
const journalModule = new URL("../dist/services/operations/obsidianNoteReplaceJournal.js", import.meta.url).href;
const cacheModule = new URL("../dist/services/obsidianRestAPI/vaultCache/index.js", import.meta.url).href;
const logsParent = fileURLToPath(new URL("../logs/", import.meta.url));
await mkdir(logsParent, { recursive: true });
const logs = await mkdtemp(path.join(logsParent, "operon-write-fixture-"));

async function start(mode = "headless-filesystem", profile = "tasks", options = {}) {
  const client = new Client({ name: "operon-filesystem-write-fixture", version: "1" });
  let bootstrap = `Date.now = () => ${options.instant ?? instant};\n`;
  if (options.cacheSkew) bootstrap += `
    import { VaultCacheService } from ${JSON.stringify(cacheModule)};
    const originalGetEntry = VaultCacheService.prototype.getEntry;
    let skewNext = true;
    VaultCacheService.prototype.getEntry = async function (relative) {
      const entry = await originalGetEntry.call(this, relative);
      if (!entry || relative !== ${JSON.stringify("/" + racePath)} || !skewNext) return entry;
      skewNext = false;
      return { ...entry, mtime: entry.mtime + 1 };
    };`;
  if (options.phone) bootstrap += `
    import { GovernedNoteReplaceRuntime } from ${JSON.stringify(runtimeModule)};
    import { appendFile } from 'node:fs/promises';
    const originalApply = GovernedNoteReplaceRuntime.prototype.apply;
    GovernedNoteReplaceRuntime.prototype.apply = async function (...args) {
      await appendFile(${JSON.stringify(path.join(vault, phonePath))}, 'Phone edit.\\n');
      return originalApply.apply(this, args);
    };`;
  if (options.crash) bootstrap += `
    import { ObsidianNoteReplaceJournal } from ${JSON.stringify(journalModule)};
    const record = ObsidianNoteReplaceJournal.prototype.recordEffectAttempt;
    ObsidianNoteReplaceJournal.prototype.recordEffectAttempt = function (...args) {
      record.apply(this, args);
      process.exit(91);
    };`;
  if (options.relocationFault) bootstrap += `
    import { GovernedNoteReplaceRuntime } from ${JSON.stringify(runtimeModule)};
    import { appendFile } from 'node:fs/promises';
    const apply = GovernedNoteReplaceRuntime.prototype.apply;
    GovernedNoteReplaceRuntime.prototype.apply = async function (ref, ...args) {
      const result = await apply.call(this, ref, ...args);
      if (result.outcome === 'committed' && this.inspect(ref).projection?.proof.relocationPart === 'destination') {
        const changed = ${JSON.stringify(options.relocationFault.phonePath ?? null)};
        if (changed) await appendFile(changed, 'Phone edit.\\n');
        else process.exit(92);
      }
      return result;
    };`;
  if (options.repeatFault) bootstrap += `
    import { ObsidianNoteReplaceJournal } from ${JSON.stringify(journalModule)};
    const [part, method] = ${JSON.stringify(options.repeatFault)};
    const original = ObsidianNoteReplaceJournal.prototype[method];
    ObsidianNoteReplaceJournal.prototype[method] = function (id, ...args) {
      const result = original.call(this, id, ...args);
      const proof = this.get(id)?.projection?.proof;
      const target = proof?.repeatRollback ? 'rollback' : proof?.repeatRegistryPart ? 'registry' : proof?.repeatPart ? 'note' : '';
      if (target === part) process.exit(93);
      return result;
    };`;
  if (options.repeatExternal) bootstrap += `
    import { GovernedNoteReplaceRuntime } from ${JSON.stringify(runtimeModule)};
    import { writeFile } from 'node:fs/promises';
    const original = GovernedNoteReplaceRuntime.prototype.apply;
    GovernedNoteReplaceRuntime.prototype.apply = async function (ref, ...args) {
      const proof = this.inspect(ref).projection?.proof;
      if (proof?.repeatPart && !proof.repeatRollback && Boolean(proof.repeatRegistryPart) === ${options.repeatExternal.part === "registry"}) {
        await writeFile(${JSON.stringify(path.join(vault, options.repeatExternal.path))}, ${JSON.stringify(options.repeatExternal.content)});
      }
      return original.call(this, ref, ...args);
    };`;
  if (options.atomicUnavailable) bootstrap += `
    import { GovernedNoteReplaceRuntime } from ${JSON.stringify(runtimeModule)};
    const filesystemStatus = GovernedNoteReplaceRuntime.prototype.filesystemStatus;
    GovernedNoteReplaceRuntime.prototype.filesystemStatus = async function () {
      const status = await filesystemStatus.call(this);
      return { ...status, backend: { ...status.backend, headlessReplacement: 'unavailable' } };
    };`;
  const startup = path.join(root, `preload-${clients.length}.mjs`);
  await writeFile(startup, bootstrap);
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--import", pathToFileURL(startup).href, entry], cwd: root,
    env: { ...isolatedStateEnv(), OBSIDIAN_VAULT: vault, OBSIDIAN_RUNTIME_MODE: mode,
      OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(state, "cache.sqlite"),
      MCP_HEADLESS_GOVERNED_JOURNAL_PATH: path.join(state, "governed.sqlite"),
      OBSIDIAN_ENABLE_CACHE: "true", OBSIDIAN_BASE_URL: "http://127.0.0.1:9", OBSIDIAN_API_KEY: "",
      MCP_TRANSPORT_TYPE: "stdio", MCP_TOOL_PROFILE: profile, MCP_WRITE_MODE: options.writeMode ?? "full",
      OPERON_MUTATIONS_ENABLED: "true", MCP_VAULT_INSTRUCTIONS: options.instructions ?? "off",
      MCP_LOG_LEVEL: "error", LOGS_DIR: logs, SEMANTIC_SEARCH_PREWARM: "false",
      TZ: zone, OPTIMIKE_VAULT_TIMEZONE: zone, MCP_HEADLESS_ALLOW_TRANSIENT_ABSENCE: "true" }, stderr: "pipe",
  });
  clients.push({ client, transport });
  let startupDiagnostic = "";
  transport.stderr?.on("data", chunk => { startupDiagnostic = (startupDiagnostic + chunk.toString()).slice(-8192); });
  try { await client.connect(transport); }
  catch (error) {
    const diagnostic = startupDiagnostic.match(/(?:FATAL: [^\n]+|Environment validation failed for \d+ setting\(s\)|Error \[[A-Z_]+\])/gu);
    throw new Error(`Synthetic ${mode} ${profile} startup failed${diagnostic ? ` (${diagnostic.join(", ")})` : ""}.`, { cause: error });
  }
  return client;
}

async function tool(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const payload = JSON.parse(result.content[0].text);
  return { error: Boolean(result.isError), payload, code: payload.error?.code, reason: payload.error?.details?.reasonCode };
}

async function call(client, name, args) {
  const result = await tool(client, name, args);
  assert.equal(result.error, false, `${name}: ${JSON.stringify(result.payload)}`);
  if (name === "operon_list_pending_recoveries") return OperonFilesystemPendingRecoveriesSchema.parse(result.payload);
  if (["operon_create_task", "operon_update_task", "operon_transition_task", "operon_recover_mutation"].includes(name)) {
    return OperonFilesystemMutationResultSchema.parse(result.payload);
  }
  return result.payload;
}

async function rejects(client, name, args, code) {
  const result = await tool(client, name, args);
  assert.equal(result.error, true, `${name}: ${JSON.stringify(result.payload)}`);
  assert.equal(result.code, code, `${name}: ${JSON.stringify(result.payload)}`);
  return result;
}

async function profile(client, profileName, registrationMode) {
  const names = (await client.listTools()).tools.map(row => row.name).sort((a, b) => a.localeCompare(b));
  assert.deepEqual(names, compileToolProfileNames({ profile: profileName, registrationMode, availableStaticRequirements: ["vault-cache"] }));
  return names;
}

const task = async (client, operonId) => (await call(client, "operon_get_task", { operonId, forceRefresh: true })).task;
const read = relative => readFile(path.join(vault, relative));
const bytes = async (relative, expected) => assert.deepEqual(await read(relative), Buffer.from(expected));
const payload = (row, key, changes = {}) => ({ operonId: row.operonId, expectedRevision: row.revision,
  idempotencyKey: key, dryRun: false, ...changes });

if (scheduleCapture) {
  const { pipelines, priorities, defaultPriority, defaultPipelineName } = scheduleCapture.operon;
  const { filters } = scheduleCorpus.operon;
  const dateConfig = JSON.parse(setup.get(".obsidian/plugins/frontmatter-date-manager/data.json"));
  setup.clear();
  for (const [relative, content] of Object.entries(scheduleCorpus.files)) setup.set(relative, content);
  if (workflowReplay && seed === undefined) {
    const template = scheduleCorpus.files["relocation-paragraph.md"];
    for (const [name, id, field] of [
      ["Malformed relocation.md", "badrel1", "datetimeEnd"],
      ["Malformed periodic.md", "badper1", "datetimeStart"],
      ["Malformed recurrence.md", "badrec1", "datetimeEnd"],
    ]) {
      const source = name === "Malformed recurrence.md" ? scheduleCorpus.files["change-repeat.md"] : template;
      setup.set(name, source.replace(/operonId:: [a-z0-9]{7}/u, "operonId:: " + id)
        .replace(/repeatSeriesId:: [a-z0-9]+/u, "repeatSeriesId:: badseries")
        .replace(new RegExp(field + ":: [^}]+", "u"), field + ":: 2026-03-29T09:00:60"));
    }
    setup.set("Malformed target.md", "# Destination\n\n\n");
    for (const prefix of ["Crash", "Edited"]) {
      setup.set(prefix + " source.md", template.replace("flow006", prefix === "Crash" ? "crash99" : "phone99"));
      setup.set(prefix + " target.md", "# Destination\n\n\n");
    }
  }
  setup.set(".obsidian/community-plugins.json", JSON.stringify(["frontmatter-date-manager", "operon"]));
  setup.set(".obsidian/plugins/frontmatter-date-manager/data.json", JSON.stringify({
    ...dateConfig, filterRules: [...setup.keys()].filter(key => key.endsWith(".md")).join("\n"),
  }));
  setup.set(".obsidian/plugins/operon/manifest.json", JSON.stringify({ version: "4.6.0" }));
  setup.set(".obsidian/plugins/operon/data.json", JSON.stringify({
    schemaVersion: 3, taxonomy: { pipelines: { defaultPipelineName, pipelines }, priorities: { priorities, defaultPriority } },
    ...(workflowReplay ? { ui: { taskCreationProfile: {
      manageDailyNotesWithOperon: true, dailyNoteFormat: "YYYY-MM-DD", dailyNoteFolder: "", dailyNoteTemplate: "",
      createDailyNotesAsOperonTask: false, inlineTaskHeading: "New Todo", inlineTaskDailyNoteAddStartDate: false,
      inlineTaskDailyNoteAddScheduledDate: false, manageWeeklyNotesWithOperon: true, weeklyNoteFormat: "YYYY-MM-DD",
      weeklyNoteFolder: "", weeklyNoteTemplate: "", createWeeklyNotesAsOperonTask: false,
    } } } : {}),
    views: { filters: { filterIds: filters.map(row => row.id),
      itemsById: Object.fromEntries(filters.map(row => [row.id, { name: row.id, matchLogic: "all", ...row }])) } },
  }));
}

function sortedGroups(ids, values) {
  const groups = [];
  for (const id of ids) {
    const value = values.get(id) ?? "";
    if (groups.at(-1)?.value !== value) groups.push({ value, ids: [] });
    groups.at(-1).ids.push(id);
  }
  return groups.map(group => ({ ...group, ids: group.ids.sort() }));
}

async function replaySchedule() {
  assert.equal(scheduleCapture.status, "captured");
  assert.equal(scheduleCapture.obsidianVersion, "1.15.1");
  assert.equal(scheduleCapture.operon.version, "4.6.0");
  assert.equal(scheduleCapture.artifact.sha256, pinnedDigest);
  assert.equal(scheduleCapture.operon.artifactDigest, operonBundleDigest);
  assert.equal(scheduleCapture.filesystem, "ext4");
  assert.equal(scheduleCapture.corpusDigest, scheduleCorpus.corpusDigest);
  if (workflowReplay) return replayWorkflows();
  const client = await start("headless-filesystem", "full");
  const nativeRows = new Map();
  const unsupported = new Set();
  const outcomes = scheduleCapture.operon.cases;
  assert.equal(outcomes.length, scheduleCorpus.operon.cases.length);
  for (const [index, scenario] of scheduleCorpus.operon.cases.entries()) {
    const captured = outcomes[index];
    const row = await task(client, scenario.id);
    assert.equal(captured.name, scenario.name);
    assert.equal(captured.before, scheduleCorpus.files[scenario.path]);
    if (scenario.operation === "relocate-inline") {
      assert.equal(captured.outcome, "committed");
      assert.notEqual(captured.after, captured.before);
      assert.ok(captured.destination.includes(row.operonId));
      unsupported.add(row.operonId);
      for (const id of captured.destination.matchAll(/\{\{operonId:: (\w+)\}\}/gu)) unsupported.add(id[1]);
      await bytes(scenario.path, captured.before);
      await bytes("Move.md", scheduleCorpus.files["Move.md"]);
      continue;
    }
    if (scenario.name === "repeat-complete") {
      assert.equal(captured.outcome, "committed");
      assert.match(captured.after, /repeatOccurrenceDate:: 2026-04-05/u);
      assert.match(captured.after, /datetimeStart:: 2026-04-05T01:30:00/u);
      assert.match(captured.after, /datetimeEnd:: 2026-04-05T04:30:00/u);
      unsupported.add(row.operonId);
      for (const id of captured.after.matchAll(/\{\{operonId:: (\w+)\}\}/gu)) unsupported.add(id[1]);
      const refusal = await rejects(client, "operon_transition_task", payload(row, "native-" + scenario.name, { intent: "complete" }), "SERVICE_UNAVAILABLE");
      assert.equal(refusal.reason, "operon_filesystem_live_required");
      await bytes(scenario.path, captured.before);
      continue;
    }
    assert.equal(captured.outcome, "committed", JSON.stringify(captured));
    const name = scenario.operation === "transition" ? "operon_transition_task" : "operon_update_task";
    const { description, tags, ...fields } = scenario.fields ?? {};
    const patch = { description, tags, ...(Object.keys(fields).length ? { fields: Object.fromEntries(
      Object.entries(fields).map(([key, value]) => [key, String(value ?? "")]),
    ) } : {}) };
    const request = payload(row, "native-" + scenario.name, scenario.operation === "transition"
      ? { status: "Project." + scenario.status } : { patch });
    const applied = await call(client, name, request);
    assert.equal(applied.status, "applied", scenario.name);
    if (scenario.name === "spring") {
      const reverse = Object.fromEntries(Object.entries(patch.fields).reverse());
      const reuse = await rejects(client, name, { ...request, patch: { fields: reverse } }, "CONFLICT");
      assert.equal(reuse.reason, "idempotency_key_reused");
    }
    await bytes(scenario.path, captured.after);
    const after = await task(client, row.operonId);
    for (const [field, value] of [["datetimeStart", after.dates.datetimeStart], ["datetimeEnd", after.dates.datetimeEnd]]) {
      const nativeValue = new RegExp("(?:^" + field + ": |\\{\\{" + field + ":: )([0-9T:-]+)", "mu").exec(captured.after)?.[1];
      assert.equal(value, nativeValue ?? null, scenario.name + " " + field);
    }
    nativeRows.set(row.operonId, after);
  }

  let createdId;
  if (scheduleCapture.operon.create) {
    assert.equal(scheduleCapture.operon.create.outcome, "committed");
    const status = scheduleCapture.operon.pipelines[0].statuses.find(row => row.label === "Planned");
    const created = await call(client, "operon_create_task", { dryRun: false, idempotencyKey: "create-scheduled",
      task: { source: "inline", targetPath: "Create.md", description: "Created slot", statusId: status.id,
        fields: { datetimeStart: "2026-03-29T23:30:00", estimate: "7200" }, tags: [] } });
    assert.equal(created.status, "applied");
    createdId = created.after.operonId;
    await bytes("Create.md", scheduleCapture.operon.create.after.replace("{{operonId:: created}}", "{{operonId:: " + createdId + "}}"));
    nativeRows.set(createdId, await task(client, createdId));
    for (const captured of scheduleCapture.operon.periodic) {
      const { periodicKind, sources } = captured;
      assert.equal(captured.outcome, "committed");
      assert.equal(sources.length, 1);
      assert.equal(sources[0].path, periodicKind === "daily" ? "2026-03-29.md" : "2026-03-23.md");
      const periodic = await rejects(client, "operon_create_periodic_task", {
        dryRun: false, idempotencyKey: "periodic-" + periodicKind,
        periodic: { description: "Created slot", periodicKind, statusId: status.id,
          ...(periodicKind === "daily" ? { routeDate: "2026-03-29" } : {}),
          fields: { datetimeStart: "2026-03-29T23:30:00", estimate: "7200" } },
      }, "SERVICE_UNAVAILABLE");
      assert.equal(periodic.reason, "operon_filesystem_live_required");
      for (const source of sources) {
        for (const id of source.after.matchAll(/\{\{operonId:: (\w+)\}\}/gu)) unsupported.add(id[1]);
        await bytes(source.path, source.before);
      }
    }
  }

  for (const [index, captured] of scheduleCapture.operon.filters.entries()) {
    const spec = scheduleCorpus.operon.filters[index];
    assert.equal(captured.ok, true, JSON.stringify(captured));
    assert.equal(captured.id, spec.id);
    const list = async () => {
      const ids = [];
      let cursor;
      do {
        const page = await call(client, "operon_query_saved_filter", { filterSetId: spec.id, limit: 3, cursor });
        assert.equal(page.ok, true, JSON.stringify(page));
        ids.push(...page.tasks.map(row => row.operonId));
        cursor = page.nextCursor;
      } while (cursor);
      return ids;
    };
    const actual = await list();
    assert.deepEqual(await list(), actual, spec.id + " deterministic pagination");
    const nativeIds = captured.ids.map(id => id === "created" ? createdId : id).filter(id => !unsupported.has(id));
    const actualIds = actual.filter(id => !unsupported.has(id));
    if (spec.sorts.length) {
      const values = new Map([...nativeRows].map(([id, row]) => [id, row.fields[spec.sorts[0].field]]));
      assert.deepEqual(sortedGroups(actualIds, values), sortedGroups(nativeIds, values), spec.id);
    } else {
      assert.deepEqual(actualIds.sort(), nativeIds.sort(), spec.id);
    }
  }
  console.log("Operon native time-slot replay passed for " + zone + (seed === undefined ? "" : ", seed " + seed) + ".");
}

async function replayWorkflows() {
  const client = await start("headless-filesystem", "full");
  const capture = scheduleCapture.operon;
  const registryPath = ".obsidian/plugins/operon/state/repeat-series.json";
  async function useNativeRegistryBaseline(native, seriesId) {
    const { before, after } = native.registry;
    assert.notEqual(after, before, "the native effect changes the registry");
    const previous = before === null ? { version: 5, series: {} } : JSON.parse(before);
    const next = JSON.parse(after);
    assert.equal(previous.version, 5);
    assert.equal(next.version, 5);
    const { [seriesId]: previousSeries, ...previousOthers } = previous.series;
    const { [seriesId]: nextSeries, ...nextOthers } = next.series;
    assert.deepEqual(previousOthers, nextOthers, "unrelated series are preserved");
    assert.deepEqual(previousSeries ?? null, native.series.before);
    assert.deepEqual(nextSeries, native.series.after);
    const target = path.join(vault, registryPath);
    if (before === null) await rm(target, { force: true });
    else {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, before);
    }
    return async () => {
      if (before === null) await assert.rejects(read(registryPath), { code: "ENOENT" });
      else await bytes(registryPath, before);
    };
  }
  assert.equal(capture.cases.length, scheduleCorpus.operon.cases.length);
  for (const [index, scenario] of scheduleCorpus.operon.cases.entries()) {
    const native = capture.cases[index];
    assert.equal(native.name, scenario.name);
    await bytes(scenario.path, native.before);
    const row = await task(client, scenario.id);
    const key = "workflow-" + scenario.name;
    if (scenario.operation === "relocate-inline") {
      const request = payload(row, key, { targetPath: scenario.destination });
      if (native.outcome === "no-blank-line") {
        const refusal = await rejects(client, "operon_relocate_task", request, "SERVICE_UNAVAILABLE");
        assert.equal(refusal.reason, "operon_relocation_no_blank_line");
      } else {
        assert.equal(native.outcome, "committed", JSON.stringify(native));
        const preview = await call(client, "operon_relocate_task", { ...request, dryRun: true, idempotencyKey: "preview-" + key });
        assert.equal(preview.status, "planned");
        await bytes(scenario.path, native.before);
        await bytes(scenario.destination, scheduleCorpus.files[scenario.destination]);
        assert.equal((await call(client, "operon_relocate_task", request)).status, "applied");
        assert.equal((await call(client, "operon_relocate_task", request)).status, "already-applied");
        assert.equal((await task(client, scenario.id)).path, scenario.destination);
      }
      await bytes(scenario.path, native.after);
      await bytes(scenario.destination, native.destination);
    } else if (scenario.operation === "update") {
      assert.equal(native.outcome, "committed");
      const request = payload(row, key, { patch: { fields: scenario.fields } });
      assert.equal((await call(client, "operon_update_periodic_scheduling", request)).status, "applied");
      await bytes(scenario.path, native.after);
    } else if (scenario.operation === "transition") {
      assert.equal(native.outcome, "committed");
      const unchanged = await useNativeRegistryBaseline(native, scenario.seriesId);
      const { baseTemporalTemplate: slot } = native.series.after;
      assert.equal(slot.mode, "timed");
      assert.deepEqual([slot.startTime, slot.endTime], ["01:30:00", "03:30:00"]);
      const active = scenario.instant ? await start("headless-filesystem", "full", { instant: Date.parse(scenario.instant) }) : client;
      const request = payload(await task(active, scenario.id), key, { intent: "complete" });
      const dryRun = { ...request, dryRun: true, idempotencyKey: "preview-" + key };
      if (native.registry.before === null) {
        for (const input of [dryRun, request]) {
          const refusal = await rejects(active, "operon_transition_task", input, "SERVICE_UNAVAILABLE");
          assert.equal(refusal.reason, "operon_repeat_registry_missing");
        }
        await bytes(scenario.path, native.before);
        await unchanged();
      } else {
        assert.equal((await call(active, "operon_transition_task", dryRun)).status, "planned");
        await bytes(scenario.path, native.before);
        await unchanged();
        const result = await call(active, "operon_transition_task", request);
        assert.equal(result.status, "applied");
        assert.match(result.nextOccurrenceId, /^[a-z0-9]{7}$/u);
        assert.notEqual(result.nextOccurrenceId, scenario.id);
        // The native writer allocates a fresh random Operon ID.
        await bytes(scenario.path, native.after.replace(/(\[ \].*?\{\{operonId:: )[a-z0-9]{7}/u, "$1" + result.nextOccurrenceId));
        await bytes(registryPath, native.registry.after);
        assert.equal((await call(active, "operon_transition_task", request)).status, "already-applied");
        assert.equal((await task(active, result.nextOccurrenceId)).checkbox, "open");
        assert.equal((await task(active, scenario.id)).checkbox, "done");
      }
      assert.deepEqual((await call(active, "operon_list_pending_recoveries")).recoveries, []);
    } else if (scenario.operation === "update-recurrence") {
      assert.equal(native.outcome, "committed", JSON.stringify(native));
      assert.equal(native.registry.before, native.registry.after);
      await mkdir(path.dirname(path.join(vault, registryPath)), { recursive: true });
      await writeFile(path.join(vault, registryPath), native.registry.before);
      const request = payload(row, key, { scope: "this-and-following", changes: scenario.fields });
      assert.equal((await call(client, "operon_update_recurrence", request)).status, "applied");
      await bytes(scenario.path, native.after);
      await bytes(registryPath, native.registry.before);
    } else {
      assert.equal(native.outcome, "committed", JSON.stringify(native));
      const unchanged = await useNativeRegistryBaseline(native, scenario.seriesId);
      assert.deepEqual(native.series.after.skipDates, scenario.skips);
      assert.equal(native.before, native.after, "native skip only changes the registry");
      const request = payload(row, key, { scope: "this-and-following", changes: { skipDate: scenario.skips[0] } });
      const preview = await call(client, "operon_update_recurrence", { ...request, dryRun: true, idempotencyKey: "preview-" + key });
      assert.equal(preview.status, "planned");
      await bytes(scenario.path, native.before);
      await unchanged();
      assert.equal((await call(client, "operon_update_recurrence", request)).status, "applied");
      assert.equal((await call(client, "operon_update_recurrence", request)).status, "already-applied");
      await bytes(scenario.path, native.before);
      await bytes(registryPath, native.registry.after);
    }
  }
  if (seed === undefined) {
    const beforeRegistry = await read(registryPath);
    for (const [id, name, operation, input] of [
      ["badrel1", "Malformed relocation.md", "operon_relocate_task", { targetPath: "Malformed target.md" }],
      ["badper1", "Malformed periodic.md", "operon_update_periodic_scheduling", { patch: { fields: { dateScheduled: null } } }],
      ["badrec1", "Malformed recurrence.md", "operon_update_recurrence", {
        scope: "this-and-following", changes: { repeat: "mode=schedule|freq=week|interval=2" },
      }],
    ]) {
      const row = await task(client, id);
      for (const dryRun of [true, false]) {
        const refusal = await rejects(client, operation, payload(row, "malformed-" + id + "-" + dryRun, { ...input, dryRun }), "SERVICE_UNAVAILABLE");
        assert.equal(refusal.reason, "operon_filesystem_stored_schedule_unsupported");
        await bytes(name, setup.get(name));
        await bytes("Malformed target.md", setup.get("Malformed target.md"));
        assert.deepEqual(await read(registryPath), beforeRegistry);
      }
    }

    const statusId = capture.pipelines[0].statuses.find(row => row.label === "Planned").id;
    const [{ path: dailyPath }] = capture.periodic.find(record => record.periodicKind === "daily").sources;
    const invalidCreate = await rejects(client, "operon_create_periodic_task", { dryRun: false, idempotencyKey: "invalid-periodic-create",
      periodic: { periodicKind: "daily", statusId, description: "Invalid time", fields: { datetimeStart: "2026-03-29T24:00:00" } } },
    "VALIDATION_ERROR");
    assert.equal(invalidCreate.reason, "operon_filesystem_invalid_datetime");
    await bytes(dailyPath, setup.get(dailyPath));
    for (const record of capture.periodic) {
      const { periodicKind } = record;
      assert.equal(record.outcome, "committed", JSON.stringify(record));
      const [native] = record.sources;
      const result = await call(client, "operon_create_periodic_task", { dryRun: false, idempotencyKey: "workflow-create-" + periodicKind,
        periodic: { periodicKind, statusId, description: "Created slot",
          fields: { datetimeStart: "2026-03-29T23:30:00", estimate: "7200" } } });
      assert.equal(result.status, "applied");
      await bytes(native.path, native.after.replace(/\{\{operonId:: [a-z0-9]{7}\}\}/u, "{{operonId:: " + result.after.operonId + "}}"));
    }

    const sourcePath = "Crash source.md";
    const destinationPath = "Crash target.md";
    const crash = await start("headless-filesystem", "full", { relocationFault: {} });
    const request = payload(await task(crash, "crash99"), "workflow-crash-relocation", { targetPath: destinationPath });
    await assert.rejects(call(crash, "operon_relocate_task", request), /closed/u);
    assert.match((await read(destinationPath)).toString(), /operonId:: crash99/u);
    await bytes(sourcePath, setup.get(sourcePath));
    const resumed = await start("headless-filesystem", "full");
    const pending = (await call(resumed, "operon_list_pending_recoveries")).recoveries;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].mutationKind, "operon_relocate_task");
    const input = { recoveryRef: pending[0].recoveryRef, idempotencyKey: "workflow-recover-crash", recovery: { kind: "developer-api" } };
    const rollback = await rejects(resumed, "operon_recover_mutation", input, "CONFLICT");
    assert.equal(rollback.reason, "operon_relocation_rolled_back");
    const replayedRollback = await rejects(resumed, "operon_recover_mutation", input, "CONFLICT");
    assert.equal(replayedRollback.reason, "operon_relocation_rolled_back");
    await bytes(sourcePath, setup.get(sourcePath));
    await bytes(destinationPath, setup.get(destinationPath));
    assert.equal((await task(resumed, "crash99")).path, sourcePath);
    assert.deepEqual((await call(resumed, "operon_list_pending_recoveries")).recoveries, []);

    const editedSource = "Edited source.md";
    const editedTarget = "Edited target.md";
    const editing = await start("headless-filesystem", "full", { relocationFault: { phonePath: path.join(vault, editedSource) } });
    const edited = payload(await task(editing, "phone99"), "workflow-phone-cas", { targetPath: editedTarget });
    const conflict = await rejects(editing, "operon_relocate_task", edited, "CONFLICT");
    assert.equal(conflict.reason, "operon_relocation_rolled_back");
    await bytes(editedSource, setup.get(editedSource) + "Phone edit.\n");
    await bytes(editedTarget, setup.get(editedTarget));
  }
  if (seed === undefined && zone === "Europe/Paris") await replayRepeatFaults(client, capture, registryPath);
  console.log("Operon timed workflow replay passed for " + zone + (seed === undefined ? "" : ", seed " + seed) + ".");
}

async function replayRepeatFaults(client, capture, registryPath) {
  const scenario = scheduleCorpus.operon.cases.find(row => row.name === "complete-registered");
  const native = capture.cases.find(row => row.name === scenario.name);
  const set = (relative, content) => writeFile(path.join(vault, relative), content);
  const reset = () => Promise.all([set(scenario.path, native.before), set(registryPath, native.registry.before)]);
  const attempt = "recordEffectAttempt";
  const stage = "recordFilesystemStage";
  const publish = "confirmFilesystemPublication";
  const faultCases = [
    ["registry", attempt, "operon_repeat_conflict"],
    ["registry", stage, "operon_repeat_conflict"],
    ["registry", publish, "operon_repeat_rolled_back"],
    ["note", attempt, "operon_repeat_rolled_back"],
    ["note", stage, "operon_repeat_rolled_back"],
    ["note", publish, "applied"],
    ["rollback", stage, "operon_repeat_rolled_back"],
    ["rollback", publish, "operon_repeat_rolled_back"],
  ];
  for (const [part, method, expected] of faultCases) {
    await reset();
    const key = part + "-" + method;
    const fault = part === "rollback" ? ["registry", publish] : [part, method];
    const crashed = await start("headless-filesystem", "full", { repeatFault: fault });
    const request = payload(await task(crashed, scenario.id), "crash-" + key, { intent: "complete" });
    await assert.rejects(call(crashed, "operon_transition_task", request), /closed/u, key);
    const { recoveries } = await call(client, "operon_list_pending_recoveries");
    assert.equal(recoveries.length, 1, key);
    assert.match(recoveries[0].recoveryRef, /^operon-filesystem-repeat:v1:/u);
    const recovery = { recoveryRef: recoveries[0].recoveryRef, idempotencyKey: "recover-" + key, recovery: { kind: "developer-api" } };
    if (part === "rollback") {
      const interruptedRollback = await start("headless-filesystem", "full", { repeatFault: [part, method] });
      await assert.rejects(call(interruptedRollback, "operon_recover_mutation", recovery), /closed/u, key);
      assert.equal((await call(client, "operon_list_pending_recoveries")).recoveries.length, 1);
    }
    if (expected === "applied") {
      const receipt = await call(client, "operon_recover_mutation", recovery);
      assert.equal(receipt.status, "applied", key);
      assert.equal((await call(client, "operon_recover_mutation", recovery)).status, "already-applied", key);
      await bytes(registryPath, native.registry.after);
      const expectedNote = native.after.replace(/(\[ \].*?\{\{operonId:: )[a-z0-9]{7}/u, "$1" + receipt.nextOccurrenceId);
      await bytes(scenario.path, expectedNote);
      assert.equal((await task(client, receipt.nextOccurrenceId)).checkbox, "open");
      assert.equal((await task(client, scenario.id)).checkbox, "done");
    } else {
      assert.equal((await rejects(client, "operon_recover_mutation", recovery, "CONFLICT")).reason, expected, key);
      assert.equal((await rejects(client, "operon_recover_mutation", recovery, "CONFLICT")).reason, expected, key);
      await bytes(registryPath, native.registry.before);
      await bytes(scenario.path, native.before);
      assert.equal((await task(client, scenario.id)).checkbox, "open");
    }
    assert.deepEqual((await call(client, "operon_list_pending_recoveries")).recoveries, [], key);
  }

  for (const part of ["note", "registry"]) {
    await reset();
    const editedPath = part === "registry" ? registryPath : scenario.path;
    const edit = part === "registry" ? native.registry.before.replace("Fixture", "External edit") : native.before + "\nExternal edit.\n";
    const editing = await start("headless-filesystem", "full", { repeatExternal: { part, path: editedPath, content: edit } });
    const request = payload(await task(editing, scenario.id), "repeat-external-" + part, { intent: "complete" });
    const refusal = await rejects(editing, "operon_transition_task", request, "CONFLICT");
    assert.equal(refusal.reason, part === "registry" ? "operon_repeat_conflict" : "operon_repeat_rolled_back");
    await bytes(registryPath, part === "registry" ? edit : native.registry.before);
    await bytes(scenario.path, part === "note" ? edit : native.before);
    assert.deepEqual((await call(client, "operon_list_pending_recoveries")).recoveries, []);
  }

  const skip = scheduleCorpus.operon.cases.find(row => row.name === "skip-registered");
  const nativeSkip = capture.cases.find(row => row.name === skip.name);
  await Promise.all([set(skip.path, nativeSkip.before), set(registryPath, nativeSkip.registry.before)]);
  const skipping = await start("headless-filesystem", "full", { repeatFault: ["registry", publish] });
  const skipRequest = payload(await task(skipping, skip.id), "crash-skip", {
    scope: "this-and-following", changes: { skipDate: skip.skips[0] },
  });
  await assert.rejects(call(skipping, "operon_update_recurrence", skipRequest), /closed/u);
  const { recoveries } = await call(client, "operon_list_pending_recoveries");
  assert.equal(recoveries.length, 1);
  const result = await call(client, "operon_recover_mutation", { recoveryRef: recoveries[0].recoveryRef,
    idempotencyKey: "recover-crashed-skip", recovery: { kind: "developer-api" } });
  assert.equal(result.status, "applied");
  await bytes(registryPath, nativeSkip.registry.after);
  await bytes(skip.path, nativeSkip.before);
  assert.deepEqual((await call(client, "operon_list_pending_recoveries")).recoveries, []);
}


async function runMutationRegression() {
  const first = await start();
  const names = await profile(first, "tasks", "headless-filesystem");
  for (const name of ["operon_create_task", "operon_update_task", "operon_transition_task", "operon_resolve_task",
    "operon_list_pending_recoveries", "operon_recover_mutation",
    "operon_create_periodic_task", "operon_update_periodic_scheduling", "operon_relocate_task", "operon_update_recurrence"]) assert.ok(names.includes(name), name);
  for (const name of ["operon_update_tasks", "operon_set_relationships"]) {
    assert.ok(!names.includes(name), name);
  }
  const readonly = await start("headless-readonly");
  assert.ok(!(await profile(readonly, "tasks", "headless-readonly")).includes("operon_transition_task"));
  const resolved = await call(first, "operon_resolve_task", { selector: { kind: "exact-path", filePath: textPath } });
  assert.equal(resolved.result.resolution, "resolved");
  assert.deepEqual(resolved.result.selected.locator, { representation: "inline", filePath: textPath, lineNumber: 2 });
  const initial = await task(first, "target1");
  const capabilities = (await call(first, "obsidian_runtime_status")).capabilityManifest.capabilities;
  const writer = capabilities.find(row => row.id === "operon-write");
  assert.equal(writer.authorized, process.platform !== "win32");
  assert.equal(writer.operations.find(row => row.id === "recurrence").available, process.platform !== "win32");
  if (process.platform === "win32") {
    const error = await rejects(first, "operon_transition_task", payload(initial, "windows-refusal", { intent: "complete" }), "SERVICE_UNAVAILABLE");
    assert.equal(error.reason, "headless_atomic_exchange_unavailable");
    await bytes(textPath, before);
  } else {
    const full = await start("headless-filesystem", "full", { cacheSkew: true });
    const paths = await profile(full, "full", "headless-filesystem");
    assert.ok(paths.includes("operon_update_recurrence"));
    const readonly = await start("headless-filesystem", "tasks", { writeMode: "readonly" });
    const readonlyInput = payload(initial, "readonly-preview", { intent: "cancel", dryRun: true });
    assert.equal((await call(readonly, "operon_transition_task", readonlyInput)).status, "planned");
    await rejects(readonly, "operon_transition_task", { ...readonlyInput, dryRun: false, idempotencyKey: "readonly-apply" }, "FORBIDDEN");
    const noop = payload(initial, "same-status", { statusId: "work_open" });
    const unchanged = await call(first, "operon_transition_task", noop);
    assert.equal(unchanged.noChange, true);
    assert.deepEqual(unchanged.fieldValues, {});
    assert.equal(unchanged.after.revision, initial.revision);
    assert.equal((await call(first, "operon_transition_task", noop)).status, "already-applied");
    await bytes(textPath, before);
    const preview = payload(initial, "preview-only", { intent: "complete", dryRun: true });
    assert.equal((await call(first, "operon_transition_task", preview)).status, "planned");
    await bytes(textPath, before);
    const reused = await rejects(first, "operon_transition_task", { ...preview, dryRun: false }, "CONFLICT");
    assert.equal(reused.reason, "idempotency_key_reused");
    const transitions = [
      [{ statusId: "work_active" }, "Work.Active", " ", ""],
      [{ intent: "complete" }, "Work.Done", "x", ` {{dateCompleted:: ${day}}}`],
      [{ intent: "cancel" }, "Work.Cancelled", "-", ` {{dateCancelled:: ${day}}}`],
      [{ intent: "reopen" }, "Work.Open", " ", ""],
      [{ status: "Second.Inbox" }, "Second.Inbox", " ", ""],
      [{ intent: "complete" }, "Second.Done", "x", ` {{dateCompleted:: ${day}}}`],
      [{ intent: "cancel" }, "Second.Abandoned", "-", ` {{dateCancelled:: ${day}}}`],
    ];
    for (const [index, [selector, status, mark, date]] of transitions.entries()) {
      const input = payload(await task(first, "target1"), `transition-${index}`, selector);
      const result = await call(first, "operon_transition_task", input);
      assert.equal(result.status, "applied", JSON.stringify(result));
      assert.equal(result.after.status, status);
      const expected = before.replace("- [ ]", `- [${mark}]`).replace("{{status:: Work.Open}}", `{{status:: ${status}}}${date}`)
        .replace("}}\n", `}} {{datetimeModified:: ${timestamp}}}\n`);
      const captured = { "Work.Done": native.inlineCompletion.after, "Work.Cancelled": native.inlineCancel,
        ...(index === 3 ? { "Work.Open": native.inlineReopen } : {}) };
      await bytes(textPath, `---\nmodification: ${timestamp}\n---\n` + (captured[status] ?? expected));
      assert.equal((await call(first, "operon_transition_task", input)).status, "already-applied");
    }
    const updated = await call(first, "operon_update_task", payload(await task(first, "file001"), "file-update",
      { patch: { fields: { dateDue: "2026-04-03" } } }));
    assert.equal(updated.status, "applied", JSON.stringify(updated));
    await bytes(filePath, native.fileDueUpdate.after.replace("\n---\n#", `\nmodification: ${timestamp}\n---\n#`));
    for (const [intent, expectedFile, checkbox] of [["complete", native.fileCompletion, "done"], ["reopen", native.fileReopen, "open"]]) {
      const result = await call(first, "operon_transition_task", payload(await task(first, "file001"), `file-${intent}`, { intent }));
      assert.equal(result.after.checkbox, checkbox);
      await bytes(filePath, expectedFile.replace("\ndateCompleted:", `\nmodification: ${timestamp}\ndateCompleted:`));
    }
    const bom = payload(await task(first, "bom0001"), "bom-update", { patch: { description: "Updated bytes" } });
    assert.equal((await call(first, "operon_update_task", bom)).status, "applied");
    await bytes("BOM.md", beforeSources.get("BOM.md").replace("Check bytes", "Updated bytes")
      .replace("}}\r\n", `}} {{datetimeModified:: ${timestamp}}}\r\n`));
    const created = await call(first, "operon_create_task", { idempotencyKey: "inline-create", dryRun: false,
      task: { source: "inline", targetPath: "Create.md", description: "New task", tags: ["synthetic"], fields: { dateDue: "2026-04-02" } } });
    assert.equal(created.status, "applied", JSON.stringify(created));
    assert.match(created.after.operonId, /^[a-z0-9]{7}$/u);
    await bytes("Create.md", `# Fixture destination\n${native.inlineCreation.replace("new0001", created.after.operonId)}\n`);

    for (const [filename, id, patch, captured] of [
      ["Description.md", "descrip", { description: "Updated native description" }, native.inlineDescription],
      ["Tags.md", "tags001", { tags: ["synthetic", "nested/example"] }, native.inlineTags],
    ]) {
      const result = await call(first, "operon_update_task", payload(await task(first, id), `native-${id}`, { patch }));
      assert.equal(result.status, "applied");
      await bytes(filename, `---\nmodification: ${timestamp}\n---\n${captured.replace("target1", id)}`);
    }
    const bomFile = await rejects(first, "operon_update_task", payload(await task(first, "bomfile"), "bom-file",
      { patch: { fields: { dateDue: "2026-04-03" } } }), "VALIDATION_ERROR");
    assert.equal(bomFile.reason, native.fileBomRefusal.split(":")[1]);
    await bytes("File BOM.md", beforeSources.get("File BOM.md"));

    const fileTask = await task(first, "file001");
    const fileBeforeClear = await read(filePath);
    for (const [index, invalidValue] of [7200, null, false].entries()) {
      await rejects(first, "operon_update_task", payload(fileTask, `invalid-estimate-${index}`,
        { patch: { fields: { estimate: invalidValue } } }), "VALIDATION_ERROR");
    }
    assert.deepEqual(await read(filePath), fileBeforeClear);
    const timedInline = await task(first, "timed02");
    // Status-only transitions do not normalize the stored time slot.
    assert.equal((await call(first, "operon_transition_task", payload(timedInline, "timed-status-only", { intent: "complete" }))).status, "applied");
    assert.equal((await task(first, "timed02")).dates.scheduled, null);
    const cleared = await call(first, "operon_update_task", payload(fileTask, "clear-due",
      { patch: { fields: { dateDue: "" } } }));
    assert.equal(cleared.status, "applied");
    assert.equal((await task(first, "file001")).dates.due, null);
    const clearedTask = await task(first, "file001");
    const alreadyClearedBytes = await read(filePath);
    const unchangedClear = await call(first, "operon_update_task", payload(clearedTask, "clear-absent-due",
      { patch: { fields: { dateDue: "" } } }));
    assert.equal(unchangedClear.noChange, true);
    assert.deepEqual(unchangedClear.fieldValues, {});
    assert.equal(unchangedClear.after.revision, clearedTask.revision);
    assert.deepEqual(await read(filePath), alreadyClearedBytes);

    for (const [id, relative] of [["repeat1", "Repeat.md"], ["target2", "Related.md"]]) {
      const refused = await rejects(first, "operon_transition_task", payload(await task(first, id), `guard-${id}`, { intent: "complete" }), "SERVICE_UNAVAILABLE");
      assert.equal(refused.reason, "operon_filesystem_live_required");
      await bytes(relative, beforeSources.get(relative));
    }
    const guarded = await start("headless-filesystem", "tasks", { instructions: "enforce" });
    const gatedInput = payload(await task(guarded, "gated01"), "gated-apply", { intent: "complete" });
    await rejects(guarded, "operon_transition_task", gatedInput, "FORBIDDEN");
    await bytes("Protected.md", beforeSources.get("Protected.md"));

    const race = await task(first, "race001");
    const transitionsRaced = await Promise.all([
      tool(first, "operon_transition_task", payload(race, "race-key-a", { intent: "complete" })),
      tool(full, "operon_transition_task", payload(race, "race-key-b", { intent: "cancel" })),
    ]);
    assert.equal(transitionsRaced.filter(row => !row.error && row.payload.status === "applied").length, 1, JSON.stringify(transitionsRaced));
    assert.equal(transitionsRaced.filter(row => row.error && row.code === "CONFLICT").length, 1, JSON.stringify(transitionsRaced));

    const phone = await start("headless-filesystem", "tasks", { phone: true });
    await rejects(phone, "operon_transition_task", payload(await task(phone, "phone01"), "phone-after-plan", { intent: "cancel" }), "CONFLICT");
    await bytes(phonePath, beforeSources.get(phonePath) + "Phone edit.\n");

    const crash = await start("headless-filesystem", "tasks", { crash: true });
    await assert.rejects(call(crash, "operon_transition_task", payload(await task(crash, "crash01"), "crash-apply", { intent: "complete" })), /closed/u);
    await bytes(interruptedPath, beforeSources.get(interruptedPath));
    const resumed = await start("headless-filesystem", "tasks", { instant: instant + 120_000 });
    const pending = await call(resumed, "operon_list_pending_recoveries");
    const refs = pending.recoveries.filter(row => row.mutationKind === "operon_transition_task");
    assert.equal(refs.length, 1);
    const recoveryInput = { recoveryRef: refs[0].recoveryRef, idempotencyKey: "recover-crash", recovery: { kind: "developer-api" } };
    await rejects(guarded, "operon_recover_mutation", recoveryInput, "FORBIDDEN");
    const atomicUnavailable = await start("headless-filesystem", "tasks", { atomicUnavailable: true, instant: instant + 120_000 });
    const unavailable = await rejects(atomicUnavailable, "operon_recover_mutation", recoveryInput, "SERVICE_UNAVAILABLE");
    assert.equal(unavailable.reason, "headless_atomic_exchange_unavailable");
    assert.deepEqual((await call(resumed, "operon_list_pending_recoveries")).recoveries, refs);
    await bytes(interruptedPath, beforeSources.get(interruptedPath));
    assert.equal((await call(resumed, "operon_recover_mutation", recoveryInput)).status, "applied");
    assert.equal((await call(resumed, "operon_recover_mutation", recoveryInput)).status, "already-applied");
    const reusedRecoveryKey = await rejects(resumed, "operon_transition_task",
      payload(await task(resumed, "crash01"), recoveryInput.idempotencyKey, { intent: "reopen" }), "CONFLICT");
    assert.equal(reusedRecoveryKey.reason, "idempotency_key_reused");
    assert.deepEqual((await call(resumed, "operon_list_pending_recoveries")).recoveries, []);
    assert.equal((await task(resumed, "crash01")).dates.modified, timestamp, "Recovery must publish the originally sealed task timestamp");

    const crashBeforeEdit = await start("headless-filesystem", "tasks", { crash: true });
    const interruptedInput = payload(await task(crashBeforeEdit, "crash02"), "crash-before-phone-edit", { intent: "complete" });
    await assert.rejects(call(crashBeforeEdit, "operon_transition_task", interruptedInput), /closed/u);
    const [interrupted] = (await call(resumed, "operon_list_pending_recoveries")).recoveries;
    assert.ok(interrupted);
    const phoneEdit = beforeSources.get(changedAfterCrashPath) + "Phone edited the note after interruption.\n";
    await writeFile(path.join(vault, changedAfterCrashPath), phoneEdit, "utf8");
    const conflictInput = { ...recoveryInput, recoveryRef: interrupted.recoveryRef, idempotencyKey: "recover-after-phone-edit" };
    await rejects(resumed, "operon_recover_mutation", conflictInput, "CONFLICT");
    assert.deepEqual((await call(resumed, "operon_list_pending_recoveries")).recoveries, []);
    await rejects(resumed, "operon_recover_mutation", conflictInput, "CONFLICT");
    await rejects(resumed, "operon_transition_task", interruptedInput, "CONFLICT");
    await bytes(changedAfterCrashPath, phoneEdit);

    const configPath = ".obsidian/plugins/operon/data.json";
    const prioritiesChanged = JSON.parse(setup.get(configPath));
    prioritiesChanged.taxonomy.priorities.priorities.push({ id: "p2", label: "Low" });
    const pinStatePath = path.join(vault, ".obsidian/plugins/operon/state");
    await mkdir(pinStatePath, { recursive: true });
    for (const [kind, id, filename, changeState] of [
      ["settings", "crash03", "Changed settings.md",
        () => writeFile(path.join(vault, configPath), JSON.stringify(prioritiesChanged), "utf8")],
      ["pins", "crash04", "Changed pins.md",
        () => writeFile(path.join(pinStatePath, "pinned-tasks.json"), JSON.stringify({ itemsById: { target1: { pinned: true } } }), "utf8")],
    ]) {
      const interruptedClient = await start("headless-filesystem", "tasks", { crash: true });
      const interruptedInput = payload(await task(interruptedClient, id), "crash-before-" + kind, { intent: "complete" });
      await assert.rejects(call(interruptedClient, "operon_transition_task", interruptedInput), /closed/u);
      const [entry] = (await call(resumed, "operon_list_pending_recoveries")).recoveries;
      assert.ok(entry);
      await changeState();
      const recover = { ...recoveryInput, recoveryRef: entry.recoveryRef, idempotencyKey: "recover-after-" + kind };
      for (const [name, args] of [
        ["operon_recover_mutation", recover],
        ["operon_recover_mutation", recover],
        ["operon_transition_task", interruptedInput],
      ]) {
        const conflict = await rejects(resumed, name, args, "CONFLICT");
        assert.equal(conflict.reason, "operon_filesystem_recovery_binding_changed");
        assert.equal(conflict.payload.error.message, "Operon settings or runtime state changed since the plan was sealed.");
      }
      assert.deepEqual((await call(resumed, "operon_list_pending_recoveries")).recoveries, []);
      await bytes(filename, beforeSources.get(filename));
    }
    assert.equal((await call(resumed, "operon_recover_mutation", recoveryInput)).status, "already-applied");
    const fileBeforeRouting = await read(filePath);
    const updatedConfig = { ...JSON.parse(setup.get(configPath)),
      ui: { taskCreationProfile: { fileTaskPipelineLocations: [{ pipelineId: "second", folderPath: "Routed" }] } } };
    await writeFile(path.join(vault, configPath), JSON.stringify(updatedConfig));
    const refusedRouting = await rejects(resumed, "operon_transition_task",
      payload(await task(resumed, "file001"), "file-pipeline-routing", { statusId: "second_inbox" }), "SERVICE_UNAVAILABLE");
    assert.equal(refusedRouting.reason, "operon_filesystem_live_required");
    assert.deepEqual(await read(filePath), fileBeforeRouting);
  }
  console.log("Headless Operon mutation, byte fixtures, refusal and profile checks passed.");
}

try {
  for (const [relative, content] of setup) {
    const target = path.join(vault, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await mkdir(state);
  if (scheduleCapture) await replaySchedule();
  else await runMutationRegression();
} finally {
  await Promise.allSettled(clients.map(({ transport }) => transport.close()));
  await Promise.all([root, logs].map(directory => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })));
}
