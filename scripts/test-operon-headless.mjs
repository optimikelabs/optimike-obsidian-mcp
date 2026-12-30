import "./test-support/isolated-state.mjs";

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withOperonClient, callOperon, runParity, compareTasks, compareConfigurations, parityHasUnexpectedDifferences } from "./operon-headless-parity.mjs";
import { OperonCapabilitiesSchema } from "../dist/services/operon/contract.js";
import { filesystemTaskForRead } from "../dist/services/operon/filesystemFormat.js";

const phase = process.argv[2] ?? "all";
assert.ok(["all", "inertia", "runtime", "format", "ties"].includes(phase), "Unknown test phase");
const runs = name => phase === "all" || phase === name;

const root = await mkdtemp(path.join(tmpdir(), "test-operon-headless-"));
const vault = path.join(root, "vault");
const notesPath = "Notes\u00a0fixture.md";
const filePath = "_Operon/Synthetic project.md";
const notes = [
  "# Synthetic fixture", "",
  "    - [ ] Indented code",
  "- [ ] Deliver #sample {{operonId:: child01}} {{État:: CN.Planifié}} {{priority:: A}} {{assignees:: Reader; Reviewer}} {{dateDue:: 2099-01-04}} {{dateScheduled:: 2099-01-03}} {{parentTask:: root001}} {{repeat:: every week}} {{repeatSeriesId:: rstest1}} {{repeatOccurrenceDate:: 2099-01-03}} {{progress:: 99}} {{directSubtaskCount:: 17}}",
  "  - [x] Plain checklist",
  "  - [ ] Review {{operonId:: child02}} {{État:: CN.Finished}} {{dateCompleted:: 2099-01-02}} {{assignees:: Reader}} {{parentTask:: child01}} {{blockedBy:: child01}} {{related:: root001}}",
  "- [-] Drop {{operonId:: child03}} {{État:: CN.Cancelled}} {{dateCancelled:: 2099-01-02}}",
  "- [ ] Start {{operonId:: child04}} {{État:: CN.Active}} {{dateStarted:: 2099-01-02}}",
  "~~~markdown", "- [ ] Example {{operonId:: ignore1}}", "~~~",
  "<!--", "- [ ] Example", "-->",
  "%%", "- [ ] Example", "%%",
  "- [ ] Plain checkbox",
].join("\r\n");
// No task has the status "Waiting".
const statuses = ["Open", "Planifié", "Finished", "Cancelled", "Active", "Waiting"].map((label, index) => ({
  id: "status" + index, label, isFinished: index === 2, isCancelled: index === 3,
  isScheduledTarget: index === 1, isTrackingTarget: index === 4,
}));
const pipeline = { id: "pipeline_cn", name: "CN", description: null, statuses };
const dueFilter = {
  id: "fixture-open", name: "Open Tasks", icon: null,
  rootGroup: { logic: "all", children: [
    // Without Desktop every saved filter is refused, whatever it contains.
    { fieldType: "checkbox", field: "checkbox", operator: "isOpen" },
    { fieldType: "text", field: "description", operator: "notContains", value: "sTart" },
  ] },
  sorts: [{ field: "dateDue", order: "asc" }],
};
const runtimeFilter = {
  id: "fixture-runtime", name: "Runtime filter", icon: null,
  rootGroup: { logic: "all", children: [{ fieldType: "projectSerialScope", field: "serial", operator: "isAnyOf" }] },
};
const dynamicFilter = {
  id: "fixture-dynamic", name: "Dynamic filter", icon: null,
  rootGroup: { logic: "all", children: [{ fieldType: "date", field: "dateDue", operator: "after", value: "{{today}}" }] },
};
const unknownFieldFilter = { ...dueFilter, id: "fixture-unknown-field", rootGroup: { logic: "all", children: [
  { fieldType: "text", field: "futureField", operator: "hasNoValue" },
] } };
const groupedFilter = { ...dueFilter, id: "fixture-grouped", name: "Grouped filter", groupBy: "priority" };
const indexOrderFilter = { ...dueFilter, id: "fixture-index-order", rootGroup: { logic: "all", children: [] } };
const pinnedFilter = { ...dueFilter, id: "fixture-pinned", rootGroup: { logic: "all", children: [
  { fieldType: "pinned", field: "pinned", operator: "isPinned" },
] }, sorts: [] };
const relativeFilter = { ...dueFilter, id: "fixture-relative", rootGroup: { logic: "all", children: [
  { fieldType: "date", field: "dateDue", operator: "isToday" },
] }, sorts: [] };
const fileDateFilter = { ...relativeFilter, id: "fixture-file-date", rootGroup: { logic: "all", children: [
  { fieldType: "datetime", field: "datetimeModified", operator: "after", value: "2020-01-01" },
] } };
const appointmentFilter = { ...dueFilter, id: "fixture-appointment", rootGroup: { logic: "all", children: [
  { fieldType: "datetime", field: "datetimeStart", operator: "hasAnyValue" },
] }, sorts: [] };
const projectTreeFilter = { ...dueFilter, id: "fixture-project-tree", rootGroup: { logic: "all", children: [
  { fieldType: "projectTree", field: "projectTree", operator: "matchesTree", value: "  YNTHETIC PROJ  " },
] }, sorts: [] };
const filters = [dueFilter, indexOrderFilter, runtimeFilter, dynamicFilter, groupedFilter, unknownFieldFilter, projectTreeFilter];
const priority = { id: "pr_a", label: "A", color: null, description: null };
const mapping = { canonicalKey: "status", visiblePropertyName: "État", type: "text", sync: "yes", enabled: true, isSystem: true, isInternal: false };
const virtualMappings = [
  ["description", "Description", "text"], ["checkbox", "Checkbox", "checkbox"], ["tags", "Tags", "list"],
  ["representation", "Representation", "text"], ["locator", "Source locator", "text"],
  ["pinned", "Pinned", "checkbox"], ["related", "Related", "list"],
].map(([canonicalKey, visiblePropertyName, type]) =>
  ({ canonicalKey, visiblePropertyName, type, sync: null, enabled: true, isSystem: true, isInternal: false }));
const pluginData = {
  schemaVersion: 3, settings: { language: "fr", excludedFolders: ["Unindexed", "Excluded"] },
  taxonomy: {
    pipelines: { pipelines: [pipeline], defaultPipelineName: "CN" },
    priorities: { priorities: [priority], defaultPriority: "A" },
    keyMappings: { system: [mapping], custom: [] },
  },
  views: { filters: { filterIds: filters.map(f => f.id), itemsById: Object.fromEntries(filters.map(f => [f.id, f])) } },
  ui: { taskCreationProfile: { fileTasksFolder: "_Operon" } },
  state: { pinnedTasks: { itemsById: { root001: { pinned: true } } } },
};
const statePath = path.join(vault, ".obsidian", "plugins", "operon");
const configurationFile = path.join(statePath, "data.json");
const recurrence = { repeating: false, seriesId: null, occurrenceDate: null };
function expectedTask({ id, statusIndex, description, fields = {}, dates = {}, ...overrides }) {
  const status = "CN." + statuses[statusIndex].label;
  return {
    operonId: id, source: "inline", path: notesPath, line: 4, sourceMtime: 0,
    description, checkbox: "open", status, statusId: "status" + statusIndex,
    statusLabel: statuses[statusIndex].label, pipeline: "CN", pipelineId: "pipeline_cn",
    priority: null, tier: "warm", tags: [], parentTask: null, blocking: [], blockedBy: [],
    dates: { due: null, scheduled: null, started: null, completed: null, cancelled: null, datetimeStart: null,
      datetimeEnd: null, created: null, modified: null, ...dates },
    fields: { description, status, ...(overrides.tags?.length ? { tags: overrides.tags } : {}), ...fields }, recurrence,
    revision: "fnv1a32:01234567", sourceKind: "operon-index", operonVersion: "4.6.0", bridgeVersion: "0.9.9",
    ...overrides,
  };
}
const expected = [
  expectedTask({ id: "child01", statusIndex: 1, description: "Deliver", priority: "pr_a", tags: ["sample"], parentTask: "root001",
    dates: { due: "2099-01-04", scheduled: "2099-01-03" },
    fields: { priority: "pr_a", assignees: ["Reader", "Reviewer"], dateDue: "2099-01-04", dateScheduled: "2099-01-03", parentTask: "root001" },
    recurrence: { repeating: true, seriesId: "rstest1", occurrenceDate: "2099-01-03" },
  }),
  expectedTask({ id: "child02", statusIndex: 2, description: "Review", line: 6, checkbox: "done", tier: "warm", parentTask: "child01",
    dates: { completed: "2099-01-02" }, blockedBy: ["child01"],
    fields: { dateCompleted: "2099-01-02", assignees: ["Reader"], parentTask: "child01", blockedBy: ["child01"], related: ["root001"] } }),
  expectedTask({ id: "child03", statusIndex: 3, description: "Drop", line: 7, checkbox: "cancelled", tier: "warm",
    dates: { cancelled: "2099-01-02" }, fields: { dateCancelled: "2099-01-02" } }),
  expectedTask({ id: "child04", statusIndex: 4, description: "Start", line: 8,
    dates: { started: "2099-01-02" }, fields: { dateStarted: "2099-01-02" } }),
  expectedTask({ id: "root001", statusIndex: 0, description: "Synthetic project", line: null, source: "file", path: filePath,
    tags: ["project"], properties: { sample: true },
    dates: { created: "2099-01-01T12:00:00", modified: "2099-01-01T12:00:00" },
    fields: { taskGallery: ["[[a.png]]", "[[b.png]]"], datetimeCreated: "2099-01-01T12:00:00", datetimeModified: "2099-01-01T12:00:00" } }),
];
const envelope = {
  ok: true, contractVersion: "1", stale: false, generation: 1, settingsSignature: "stub", limitations: [],
};
const capabilities = OperonCapabilitiesSchema.parse({
  status: true, configuration: true, list: true, get: true, query: true, validate: true, finder: true, relationships: true, filterQuery: true,
  create: false, update: false, convert: false, transition: false,
});
// Desktop keeps index insertion order within the missing-due-date group.
const desktopIndexOrder = [expected[4], expected[3], expected[2], expected[1], expected[0]];
const live = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
  const edge = (sourceOperonId, kind, targetOperonId) => ({ sourceOperonId, kind, targetOperonId });
  const rows = expected.map(task => ({ task: { identity: { operonId: task.operonId } } }));
  const native = (operation, result) => ({ ...envelope, source: "operon-live", operation, result });
  const indexOrder = body.filterSetId === indexOrderFilter.id;
  const filtered = indexOrder ? desktopIndexOrder :
    body.filterSetId === projectTreeFilter.id ? [expected[4], expected[0], expected[1]] : [expected[4], expected[0]];
  const offset = Number(body.cursor ?? 0);
  const filterPage = filtered.slice(offset, offset + Math.min(body.limit ?? 100, indexOrder ? 2 : 100));
  const next = offset + filterPage.length;
  const data = req.url.endsWith("/tasks/query") ? {
    ...envelope, source: "operon-live", cursor: "0", hasMore: false, tasks: expected,
    count: expected.length, total: expected.length,
  } : req.url.endsWith("/tasks/finder") ? native("finder", { rows, page: { actualCount: expected.length } })
    : req.url.endsWith("/relationships") ? native("relationships", {
      tasks: rows.filter(row => row.task.identity.operonId !== "child03" && row.task.identity.operonId !== "child04").map(row => row.task),
      relationships: body.operonId === "child01" ? {
        explicit: [edge("child01", "parent", "root001")],
        derived: [edge("child01", "child", "child02"), edge("child01", "blocking", "child02"),
          edge("child01", "ancestor", "root001"), edge("child01", "project-member", "child02")], inferred: [],
      } : {
        explicit: [edge("child02", "parent", "child01"), edge("child02", "blocked-by", "child01"),
          edge("child02", "related", "root001")],
        derived: [edge("child02", "ancestor", "child01")], inferred: [],
      },
    }) : req.url.endsWith("/tasks/filter") ? {
      ...envelope, source: "operon-live", cursor: String(offset), hasMore: next < filtered.length,
      ...(next < filtered.length ? { nextCursor: String(next) } : {}),
      tasks: filterPage, count: filterPage.length, total: filtered.length,
    } : req.url.endsWith("/validate") ? {
    ...envelope, source: "operon-runtime", taskCount: expected.length, summary: { P0: 0, P1: 0, P2: 0 }, violations: [],
  } : req.url.endsWith("/configuration") ? {
    ...envelope, source: "operon-runtime", operonVersion: "4.6.0", bridgeVersion: "0.9.9",
    configuration: {
      language: "auto", workflow: { language: "auto", defaultPipelineName: "CN",
        pipelines: [{ ...pipeline, statuses: statuses.map(s => ({ ...s, value: "CN." + s.label })) }] },
      priorities: { defaultPriority: "pr_a", items: [priority] }, keys: [...virtualMappings, { ...mapping, sync: null }],
      creation: { fileTasksFolder: "_Operon", inlineTaskSaveMode: "", inlineTaskUseDailyNote: false, inlineTaskTargetFile: "", inlineTaskHeading: "",
        inlineTaskDailyNoteAddStartDate: false, inlineTaskDailyNoteAddScheduledDate: false, taskCreatorDefaultToFileTask: false,
        taskCreatorDefaultFileTemplateId: null, fileTaskTemplateFolder: "", fileTaskParentInlineTargetMode: "", fileTaskParentFileTargetMode: "",
        availableFileTaskTemplates: [{ id: "builtin-minimal-file-task-template:pipeline_cn", name: "Minimal File Task — CN",
          path: null, kind: "builtin-pipeline-minimal", pipelineId: "pipeline_cn", description: null }] },
      automation: { autoCompleteParentWhenAllChildrenTerminal: false, cascadeCancelToDescendants: false,
        fileTaskAutoArchiveEnabled: false, fileTaskArchiveFolder: "", fileTaskArchiveDelaySeconds: 0,
        fileTaskArchiveOnlyFromFileTasksFolder: false, fileRepeatDestination: "", fileRepeatCustomFolder: "" },
      indexing: { excludedFolders: ["Excluded", "Unindexed"], fullReindexOnStartup: false, indexEventDebounceMs: 0 },
      docs: { folder: "", autoUpdateEnabled: false }, views: { filters: filters.map(({ id, name, icon, ...definition }) => ({ id, name, icon, definition })) },
    },
  } : req.url.endsWith("/status") ? {
    ...envelope, source: "operon-runtime",
    bridge: { id: "optimike-operon-bridge", version: "0.9.9", mode: "read-only" },
    operon: { present: true, version: "4.6.0", compatible: true, testedAgainst: "4.6.0", supportedRange: "4.6.0" },
    index: { ready: true, generation: 1, taskCount: expected.length, duplicateConflictCount: 0 },
    capabilities,
  } : { authenticated: true };
  res.setHeader("connection", "close");
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(data));
});

try {
  await Promise.all([mkdir(statePath, { recursive: true }), mkdir(path.join(vault, "_Operon"), { recursive: true }),
    mkdir(path.join(vault, "Excluded"), { recursive: true }), mkdir(path.join(vault, ".hidden"), { recursive: true })]);
  await Promise.all([
    writeFile(configurationFile, JSON.stringify(pluginData), "utf8"),
    writeFile(path.join(statePath, "manifest.json"), JSON.stringify({ version: "4.6.0" }), "utf8"),
    writeFile(path.join(vault, notesPath), "\ufeff" + notes, "utf8"),
    writeFile(path.join(vault, filePath), "---\r\noperonId: root001\r\nÉtat: CN.Open\r\ntags: [project]\r\ntaskGallery: ['[[a.png]]', '[[b.png]]']\r\ndatetimeCreated: 2099-01-01T12:00:00\r\ndatetimeModified: 2099-01-01T12:00:00\r\nsample: true\r\n---\r\n", "utf8"),
    writeFile(path.join(vault, ".hidden", "Ignored.md"), "- [ ] Hidden {{operonId:: hide001}}", "utf8"),
    writeFile(path.join(vault, "Excluded", "Ignored.md"), "- [ ] Excluded {{operonId:: ignore4}}", "utf8"),
  ]);
  await new Promise((resolve, reject) => live.listen(0, "127.0.0.1", resolve).once("error", reject));
  const url = "http://127.0.0.1:" + live.address().port;
  // An empty TZ exercises the unavailable server zone on Linux with Node 22.
  const options = { vault, cache: root, timeZone: "", processTimeZone: "" };
  // The disabled route must retain the Bridge/snapshot behavior even with local tasks present.
  // Empty string is the helper's sentinel for an env var that is genuinely absent.
  if (runs("inertia")) for (const profile of ["standard", "authoring", "tasks", "operational", "full"]) {
    const modes = profile === "tasks"
      ? ["live", "hybrid", "headless-readonly", "headless-guarded", "headless-filesystem"]
      : ["live", "headless-readonly"];
    for (const mode of modes) {
      const connected = mode === "live" || mode === "hybrid";
      await withOperonClient({ ...options, profile, mode, localReads: "", url, token: connected ? "synthetic-fixture" : "" }, async client => {
        const tools = (await client.listTools()).tools;
        const taskTool = tools.find(tool => tool.name === "operon_list_tasks");
        if (profile === "standard" || profile === "authoring") {
          assert.equal(taskTool, undefined, profile);
          return;
        }
        assert.ok(taskTool, profile);
        const status = await callOperon(client, "operon_status", {}, true);
        assert.equal(status.source, connected ? "operon-live" : "unavailable", profile + "/" + mode);
        if (connected) assert.equal((await callOperon(client, "operon_list_tasks")).source, "operon-live");
        else assert.equal(status.snapshot?.taskCount, undefined);
        if (!connected && profile === "tasks") {
          assert.equal(tools.some(tool => tool.name === "operon_query_saved_filter"), false);
        }
      });
    }
  }
  if (runs("inertia")) for (const mode of ["live", "hybrid"]) {
    await withOperonClient({ ...options, mode, localReads: true, url, token: "synthetic-fixture" }, async client => {
      assert.equal((await callOperon(client, "operon_status")).source, "operon-live", mode);
    });
  }
  if (runs("runtime")) await withOperonClient({ ...options, mode: "live", url, token: "synthetic-fixture" }, async liveClient => {
    const base = await liveClient.listTools();
    for (const mode of ["headless-readonly", "headless-guarded", "headless-filesystem"]) {
      const timeZone = mode === "headless-guarded" ? "Europe/Paris" : "";
      const processTimeZone = mode === "headless-readonly" ? "" : "UTC";
      await withOperonClient({ ...options, mode, timeZone, processTimeZone }, async fs => {
        const catalog = await fs.listTools();
        const tools = catalog.tools.filter(item => item.name.startsWith("operon_"));
        for (const name of ["operon_list_tasks", "operon_query_saved_filter", "operon_get_relationships"]) {
          const tool = tools.find(item => item.name === name);
          assert.equal(tool.annotations.readOnlyHint, true, name);
          const schema = structuredClone(tool.inputSchema);
          if (name === "operon_query_saved_filter") {
            assert.equal(schema.properties.forceRefresh.type, "boolean");
            delete schema.properties.forceRefresh;
          }
          assert.deepEqual(schema, base.tools.find(tool => tool.name === name).inputSchema);
        }
        for (const name of ["operon_create_task", "operon_find_tasks", "operon_get_timer_state"]) {
          assert.equal(tools.some(tool => tool.name === name), false, name);
        }
        const parity = await runParity(liveClient, fs);
        assert.equal(parity.liveCount, 5);
        assert.equal(parity.filesystemCount, 5);
        assert.deepEqual(parity.differences, []);
        assert.equal(parityHasUnexpectedDifferences(parity), false);
        assert.deepEqual(parity.surfaces, {
          operon_list_tasks_fieldIncludes: { equal: 2, different: 0, unavailable: 0 },
          operon_query_tasks_fieldIncludes: { equal: 2, different: 0, unavailable: 0 },
          operon_get_configuration: { equal: 0, different: 0, unavailable: 0, known: 1 },
          operon_validate: { equal: 1, different: 0, unavailable: 0 },
          operon_get_relationships: { equal: 2, different: 0, unavailable: 0 },
          operon_query_saved_filter: { equal: 0, different: 0, unavailable: 7 },
          operon_query_saved_filter_determinism: { equal: 0, different: 0, unavailable: 7 },
        });
        for (const name of ["operon_list_tasks", "operon_query_tasks"]) {
          for (const [selector, ids] of [
            ["reader", ["child01", "child02"]],
            [["reviewer", "reader"], ["child01"]],
            [["reviewer", "unknown"], []],
          ]) {
            for (const client of [liveClient, fs]) {
              const page = await callOperon(client, name, { fieldIncludes: { assignees: selector } });
              assert.deepEqual(page.tasks.map(row => row.operonId).sort(), ids, name);
              assert.equal(page.total, ids.length, name);
            }
          }
        }
        // Statuses: label or full value, and an unknown value is not a silent empty
        // result: refused live, reported from a synchronized copy that may be late.
        for (const [mode, client] of [["live", liveClient], ["filesystem", fs]]) {
          for (const name of ["operon_list_tasks", "operon_query_tasks"]) {
            for (const [query, ids] of [
              [{ statuses: ["Planifié"] }, ["child01"]],
              [{ statuses: ["planifié"] }, ["child01"]],
              [{ statuses: ["CN.Planifié"] }, ["child01"]],
              [{ statuses: ["Planifié".normalize("NFD")] }, ["child01"]],
              [{ statuses: ["CN.Planifié".normalize("NFD")] }, ["child01"]],
              [{ statuses: ["Planifié", "CN.Open"] }, ["child01", "root001"]],
              [{ statuses: ["Waiting"] }, []],
              [{ statusIds: ["status5"] }, []],
            ]) {
              const page = await callOperon(client, name, query);
              const label = `${mode} ${name} ${JSON.stringify(query)}`;
              assert.deepEqual(page.tasks.map(row => row.operonId).sort(), ids, label);
              assert.equal(page.total, ids.length, label);
            }
            const values = statuses.map(status => "CN." + status.label);
            for (const [query, unknown, known] of [
              [{ statuses: ["Planifié", "Unheard"] }, ["Unheard"], values],
              [{ statusIds: ["status99"] }, ["status99"], statuses.map(status => status.id)],
              [{ pipelines: ["Nope"] }, ["Nope"], ["CN"]],
              [{ pipelineIds: ["pipeline_no"] }, ["pipeline_no"], ["pipeline_cn"]],
            ]) {
              const refused = await callOperon(client, name, query, true);
              const label = `${mode} ${name} ${JSON.stringify(query)}`;
              if (mode === "filesystem") {
                assert.equal(refused.total, query.statuses ? 1 : 0, label);
                const warning = refused.limitations.find(text => text.startsWith(Object.keys(query)[0] + ": unknown value"));
                for (const value of [...unknown, ...known]) assert.ok(warning?.includes(JSON.stringify(value)), label + value);
                assert.match(warning, /misspelled, or newer than this copy/u, label);
                continue;
              }
              assert.equal(refused.error?.code, "VALIDATION_ERROR", label);
              assert.equal(refused.error.details.reasonCode, "operon_unknown_workflow_value", label);
              assert.equal(refused.error.details.nextAction, "fix_request", label);
              assert.deepEqual(refused.error.details.unknownFilters, [{ filter: Object.keys(query)[0], unknown, known }], label);
            }
          }
          const described = (await client.listTools()).tools;
          for (const name of ["operon_list_tasks", "operon_query_tasks"]) {
            const { description } = described.find(tool => tool.name === name);
            assert.match(description, /count or list tasks by status, date or priority: total is the count/u, mode + name);
            assert.match(description, /text search in notes does not count tasks correctly/u, mode + name);
          }
        }
        const health = await callOperon(fs, "operon_status");
        // Saved filters exist in this vault, but the filesystem never serves them.
        assert.equal(health.snapshot.capabilities.filterQuery, false);
        assert.doesNotThrow(() => new Intl.DateTimeFormat("en", { timeZone: health.timeZone }));
        assert.equal(health.timeZoneSource, timeZone ? "configured" : "server");
        if (timeZone) assert.equal(health.timeZone, timeZone);
        else assert.match(health.timeZoneWarning, /server's time zone/u);
        if (!timeZone && processTimeZone) assert.equal(health.timeZone, "UTC");
        if (mode !== "headless-readonly") return;
        const read = (name, args, allowError) => callOperon(fs, "operon_" + name, args, allowError);
        const config = await read("get_configuration");
        assert.equal(config.configuration.creation.fileTasksFolder, "_Operon");
        assert.deepEqual(config.configuration.keys.slice(0, 7), virtualMappings);
        assert.equal(config.configuration.creation.availableFileTaskTemplates[0].id, "builtin-minimal-file-task-template:pipeline_cn");
        assert.equal(config.configurationDifferences.find(row => row.field === "creation.availableFileTaskTemplates.folder").status, "unknown");
        assert.equal(config.configurationDifferences.find(row => row.field === "keys.sync").status, "disk");
        const changedPriority = structuredClone(config);
        changedPriority.configuration.priorities.defaultPriority = "other_priority";
        assert.equal(compareConfigurations(changedPriority, config), "different");
        assert.equal(config.configuration.priorities.defaultPriority, "pr_a");
        assert.equal(config.source, "filesystem");
        assert.equal(config.partial, false);
        const single = await read("get_task", { operonId: "root001", includeProperties: true });
        assert.equal(single.task.properties.sample, true);
        assert.equal((await read("get_task", { operonId: "root001" })).task.properties, undefined);
        const recurring = (await read("get_task", { operonId: "child01" })).task;
        assert.deepEqual(recurring.fields, expected[0].fields);
        assert.deepEqual(recurring.recurrence, expected[0].recurrence);
        const relations = await read("get_relationships", { operonId: "child01", depth: 2 });
        assert.equal(relations.source, "filesystem");
        assert.ok(relations.result.relationships.derived.some(edge => edge.kind === "blocking" && edge.targetOperonId === "child02"));
        const rootContext = relations.result.tasks.find(task => task.identity.operonId === "child01");
        assert.deepEqual(rootContext.priority, { id: priority.id, label: priority.label });
        assert.equal(rootContext.sourceRevision.contentDigest,
          createHash("sha256").update("\ufeff" + notes).digest("hex"));
        // Native Operon pages saved filters itself and its order among tied
        // tasks is unknown: without Desktop every saved filter is refused.
        const savedFilterRefused = (result, label) => {
          assert.equal(result.source, "filesystem", label);
          assert.equal(result.error?.code, "SERVICE_UNAVAILABLE", label);
          assert.equal(result.error?.details?.reasonCode, "operon_filesystem_desktop_required", label);
          assert.equal(result.error?.details?.retryable, false, label);
        };
        for (const args of [
          { filterSetId: dueFilter.id }, { filterSetId: dueFilter.id, scopePath: notesPath },
          { filterSetId: dueFilter.id, limit: 1 }, { filterSetId: dueFilter.id, limit: 1, cursor: "filesystem:000000000000000000000000:1" },
          { filterSetId: dueFilter.id, forceRefresh: true }, { filterSetId: indexOrderFilter.id },
          { filterSetId: projectTreeFilter.id }, { filterSetId: projectTreeFilter.id, scopePath: notesPath },
          { filterSetId: groupedFilter.id, scopePath: notesPath }, { filterSetId: dynamicFilter.id },
          { filterSetId: unknownFieldFilter.id }, { filterSetId: runtimeFilter.id }, { filterSetId: "absent-filter" },
        ]) {
          savedFilterRefused(await read("query_saved_filter", args, true), JSON.stringify(args));
        }
        // Malformed arguments keep their validation error.
        const malformedFilter = await read("query_saved_filter", { filterSetId: dueFilter.id, limit: 0 }, true);
        assert.equal(malformedFilter.error?.code, "VALIDATION_ERROR");
        const scopedSearch = await read("query_tasks", { search: "deliver", pathIncludes: [notesPath.toLowerCase()] });
        assert.deepEqual(scopedSearch.tasks.map(task => task.operonId), ["child01"]);
        const excludedSearch = await read("query_tasks", { search: "deliver", pathExcludes: [filePath] });
        assert.deepEqual(excludedSearch.tasks.map(task => task.operonId), ["child01"]);
        const broadSearch = await read("query_tasks", { search: "2020" }, true);
        assert.equal(broadSearch.error?.details?.reasonCode, "operon_filesystem_filter_unsupported");
        const localStatus = await callOperon(fs, "obsidian_runtime_status");
        const localCapability = localStatus.capabilityManifest.capabilities.find(row => row.id === "operon-read");
        assert.equal(localCapability.available, true);
        assert.equal(localStatus.capabilityManifest.capabilities.find(row => row.id === "operon-write").authorized, false);
        assert.deepEqual((await read("validate")).summary, { P0: 0, P1: 0, P2: 0 });
        const siblingRevision = (await read("get_task", { operonId: "child02" })).task.revision;
        await writeFile(path.join(vault, notesPath), "\ufeff" + notes.replace("Deliver #sample", "Deliver revised #sample"), "utf8");
        const update = await read("list_tasks", { forceRefresh: true });
        assert.equal(update.tasks.find(task => task.operonId === "child01").description, "Deliver revised");
        assert.equal(update.tasks.find(task => task.operonId === "child02").revision, siblingRevision);
        await writeFile(configurationFile, JSON.stringify({
          ...pluginData,
          views: { filters: { filterIds: [...filters.map(f => f.id), pinnedFilter.id, relativeFilter.id, fileDateFilter.id],
            itemsById: Object.fromEntries([...filters, pinnedFilter, relativeFilter, fileDateFilter].map(f => [f.id, f])) } },
        }), "utf8");
        for (const filter of [pinnedFilter, relativeFilter, fileDateFilter]) {
          savedFilterRefused(await read("query_saved_filter", { filterSetId: filter.id }, true), filter.id);
        }
        await writeFile(path.join(vault, notesPath), "\ufeff" + notes.replace("Deliver #sample", "Newest #sample"), "utf8");
        const cachedTask = await read("get_task", { operonId: "child01" });
        assert.equal(cachedTask.stale, true);
        assert.equal(cachedTask.freshness, "uncertain");
        const fresh = await read("list_tasks", { forceRefresh: true });
        assert.equal(fresh.stale, false);
        assert.equal(fresh.tasks.find(task => task.operonId === "child01").description, "Newest");
        const storedCreation = await read("query_tasks", { dates: [{ field: "created", on: "2099-01-01" }] });
        assert.deepEqual(storedCreation.tasks.map(task => task.operonId), ["root001"]);
        const unstoredDates = path.join(vault, "No stored dates.md");
        await writeFile(unstoredDates, "---\noperonId: clock01\n---\n");
        await read("status", { forceRefresh: true });
        for (const field of ["created", "modified"]) {
          const refusal = await read("query_tasks", { dates: [{ field, after: "2020-01-01" }] }, true);
          assert.equal(refusal.error?.details?.reasonCode, "operon_filesystem_filter_unsupported");
        }
        await rm(unstoredDates);
        const invalidStatus = path.join(vault, "Invalid.md");
        await writeFile(invalidStatus, "- [ ] Invalid status {{operonId:: wrong01}} {{status:: Open}} {{parentTask:: missing}}", "utf8");
        const invalid = await read("validate", { forceRefresh: true });
        assert.ok(invalid.violations.some(violation => violation.code === "unknown_workflow_status" && violation.operonId === "wrong01"));
        assert.ok(invalid.violations.some(violation => violation.code === "missing_parent_task" &&
          violation.operonId === "wrong01" && violation.target === "missing"));
        // A status that left the configuration stays reachable by its exact value.
        await writeFile(invalidStatus, "- [ ] Retired {{operonId:: wrong01}} {{status:: CN.Retired}}", "utf8");
        const retired = await read("query_tasks", { statuses: ["cn.retired"], forceRefresh: true });
        assert.deepEqual(retired.tasks.map(task => task.operonId), ["wrong01"]);
        // The settings copy may be older than the notes: a status it does not know
        // is found by its full value, which the warning lists when the label is
        // asked, and its pipeline total says it may be too low.
        await writeFile(invalidStatus, "- [ ] New {{operonId:: wrong01}} {{status:: CN.Nouveau}}", "utf8");
        const recent = await read("query_tasks", { statuses: ["CN.Nouveau"], forceRefresh: true });
        assert.deepEqual(recent.tasks.map(task => task.operonId), ["wrong01"]);
        const byLabel = await read("query_tasks", { statuses: ["Nouveau"] });
        assert.equal(byLabel.total, 0, "Nouveau");
        assert.match(byLabel.limitations.join("\n"), /unknown value "Nouveau".*"CN\.Nouveau"/u);
        const pipelinePage = await read("query_tasks", { pipelines: ["CN"] });
        assert.equal(pipelinePage.tasks.some(task => task.operonId === "wrong01"), false);
        assert.match(pipelinePage.limitations.join("\n"), /belong to no pipeline here, so the total may be too low/u);
        // A declared label finds a value stored in another Unicode form or case.
        for (const stored of ["CN.Planifié".normalize("NFD"), "CN.PLANIFIÉ"]) {
          await writeFile(invalidStatus, `- [ ] Form {{operonId:: wrong01}} {{status:: ${stored}}}`, "utf8");
          const page = await read("query_tasks", { statuses: ["Planifié"], forceRefresh: true });
          assert.deepEqual(page.tasks.map(task => task.operonId).sort(), ["child01", "wrong01"], JSON.stringify(stored));
        }
        // A full value selects its own status only: not a longer stored value that
        // ends with it, nor a declared label with the same text.
        await writeFile(invalidStatus, [
          "- [ ] Old {{operonId:: wrong01}} {{status:: Old.CN.Planifié}}",
          "- [ ] Later {{operonId:: wrong02}} {{status:: Prod.UK.Later}}",
          "- [ ] Alt {{operonId:: wrong03}} {{status:: Alt.CN.Planifié}}",
        ].join("\n"), "utf8");
        const altSettings = structuredClone(pluginData);
        altSettings.taxonomy.pipelines.pipelines.push({ id: "pipeline_alt", name: "Alt", description: null,
          statuses: [{ ...statuses[0], id: "alt0", label: "CN.Planifié" }] });
        await writeFile(configurationFile, JSON.stringify(altSettings), "utf8");
        for (const [value, ids] of [["CN.Planifié", ["child01"]], ["Old.CN.Planifié", ["wrong01"]],
          ["Alt.CN.Planifié", ["wrong03"]], ["UK.Later", []], ["Prod.UK.Later", ["wrong02"]]]) {
          const page = await read("query_tasks", { statuses: [value], forceRefresh: true });
          assert.deepEqual(page.tasks.map(task => task.operonId), ids, "exact " + value);
        }
        await writeFile(configurationFile, JSON.stringify(pluginData), "utf8");
        await rm(invalidStatus);
        await rm(path.join(vault, notesPath));
        assert.equal((await read("list_tasks", { forceRefresh: true })).total, 1);
        await writeFile(path.join(vault, "Duplicate.md"), "- [ ] Duplicate {{operonId:: root001}}", "utf8");
        assert.equal((await read("validate", { forceRefresh: true })).summary.P0, 1);
        for (const [tool, args] of [["get_task", { operonId: "root001" }], ["list_tasks", {}]]) {
          const duplicate = await read(tool, args, true);
          assert.equal(duplicate.error?.details?.reasonCode, "operon_filesystem_duplicate_id", tool);
        }
        // The saved-filter refusal comes before any inventory check.
        savedFilterRefused(await read("query_saved_filter", { filterSetId: dueFilter.id }, true), "duplicate");
        await rm(path.join(vault, "Duplicate.md"));
        await writeFile(configurationFile, JSON.stringify({ language: "en", pipelines: [
          { ...pipeline, statuses: statuses.map(status => ({ ...status, id: "legacy-" + status.id })) },
        ], keyMappings: [mapping] }), "utf8");
        assert.equal((await read("get_task", { operonId: "root001", forceRefresh: true })).task.statusId, "legacy-status0");
        const appointmentFile = path.join(vault, "Appointment.md");
        const invalidAppointment = "- [ ] Invalid appointment {{operonId:: app0001}} {{datetimeStart:: 2026-02-30T12:30:00}}";
        await writeFile(appointmentFile, invalidAppointment);
        const appointmentSettings = structuredClone(pluginData);
        appointmentSettings.views.filters.filterIds.push(appointmentFilter.id);
        appointmentSettings.views.filters.itemsById[appointmentFilter.id] = appointmentFilter;
        await writeFile(configurationFile, JSON.stringify(appointmentSettings));
        const appointment = await read("get_task", { operonId: "app0001", forceRefresh: true });
        assert.equal(appointment.task.dates.datetimeStart, "2026-02-30T12:30:00");
        const scheduleRefusal = await read("query_tasks", { dates: [{ field: "datetimeStart", on: "2026-02-28" }] }, true);
        assert.equal(scheduleRefusal.source, "filesystem");
        assert.equal(scheduleRefusal.error?.details?.reasonCode, "operon_filesystem_stored_schedule_unsupported");
        savedFilterRefused(await read("query_saved_filter", { filterSetId: appointmentFilter.id }, true), "appointment");
        assert.equal(await readFile(appointmentFile, "utf8"), invalidAppointment);
        await rm(appointmentFile);
        const ambiguousMarkdown = path.join(vault, "Ambiguous Markdown.md");
        await writeFile(ambiguousMarkdown, "- [ ] [outer [inner #tag] label](target) {{operonId:: link001}}", "utf8");
        try {
          const inventory = await read("list_tasks", { forceRefresh: true }, true);
          assert.equal(inventory.error?.details?.reasonCode, "operon_filesystem_inventory_incomplete");
          assert.equal(inventory.error?.details?.retryable, false);
          assert.equal(inventory.error?.details?.affectedNoteCount, 1);
          assert.equal(inventory.partial, true);
          assert.equal(inventory.freshness, "uncertain");
          savedFilterRefused(await read("query_saved_filter", { filterSetId: dueFilter.id }, true), "incomplete inventory");
          const scopedWithoutAmbiguous = await read("query_tasks", { pathExcludes: ["Ambiguous Markdown.md"] });
          assert.equal(scopedWithoutAmbiguous.partial, false);
          const validatedAmbiguous = await read("validate");
          assert.equal(validatedAmbiguous.ok, false);
          assert.ok(validatedAmbiguous.violations.some(v => v.code === "unsupported_task_syntax" && v.path === "Ambiguous Markdown.md"));
        } finally {
          await rm(ambiguousMarkdown);
        }
        const brokenFrontmatterPath = "Broken Frontmatter.md";
        const brokenFrontmatterFile = path.join(vault, brokenFrontmatterPath);
        await writeFile(brokenFrontmatterFile, "---\noperonId: badfm01\ntags: [unclosed\n---\nBody\n", "utf8");
        try {
          const inScopeList = await read("list_tasks", { forceRefresh: true }, true);
          assert.equal(inScopeList.error?.details?.reasonCode, "operon_filesystem_inventory_incomplete");
          assert.equal(inScopeList.error?.details?.retryable, false);
          assert.equal(inScopeList.error?.details?.affectedNoteCount, 1);
          assert.equal(inScopeList.partial, true);
          const inScopePath = await read("query_tasks", { pathIncludes: [brokenFrontmatterPath] }, true);
          assert.equal(inScopePath.error?.details?.reasonCode, "operon_filesystem_inventory_incomplete");
          assert.equal(inScopePath.error?.details?.retryable, false);
          const inScopeId = await read("get_task", { operonId: "badfm01" }, true);
          assert.equal(inScopeId.error?.details?.reasonCode, "operon_filesystem_inventory_incomplete");
          assert.equal(inScopeId.error?.details?.retryable, false);
          const outOfScopePath = await read("query_tasks", { pathExcludes: [brokenFrontmatterPath] });
          assert.equal(outOfScopePath.partial, false);
          assert.ok(outOfScopePath.tasks.some(task => task.operonId === "root001"));
          const outOfScopeId = await read("get_task", { operonId: "root001" });
          assert.equal(outOfScopeId.partial, false);
          assert.equal(outOfScopeId.task.operonId, "root001");
          const outOfScopeSource = await read("list_tasks", { sources: ["inline"] });
          assert.equal(outOfScopeSource.partial, false);
          const validatedFm = await read("validate");
          assert.equal(validatedFm.ok, false);
          assert.ok(validatedFm.violations.some(v => v.code === "invalid_frontmatter" && v.path === brokenFrontmatterPath));
        } finally {
          await rm(brokenFrontmatterFile);
        }
        await writeFile(path.join(vault, notesPath), "\ufeff" + notes, "utf8");
        const anglePath = "Angle links.md";
        const angleFile = path.join(vault, anglePath);
        const qualifiedDescription = 'Read [Guide](<Weekly notes.md> "[draft [v2]](draft.md#section)")';
        await writeFile(angleFile, [
          "- [ ] " + qualifiedDescription + " #outside {{operonId:: link002}}",
          "- [ ] [Guide](<a b.md> [free](draft.md#section)) {{operonId:: link003}}",
        ].join("\n"), "utf8");
        try {
          const qualified = await read("get_task", { operonId: "link002", forceRefresh: true });
          assert.deepEqual([qualified.task.description, qualified.task.tags, qualified.partial, qualified.stale],
            [qualifiedDescription, ["outside"], false, false]);
          const scoped = await read("query_tasks", { pathExcludes: [anglePath], forceRefresh: true });
          assert.equal(scoped.partial, false);
          assert.deepEqual(scoped.tasks.map(task => task.operonId).sort(),
            ["child01", "child02", "child03", "child04", "root001"]);
          const fileTasks = await read("list_tasks", { sources: ["file"] });
          assert.ok(fileTasks.tasks.some(task => task.operonId === "root001"));
          assert.equal((await read("get_configuration")).ok, true);
          for (const [tool, args] of [
            ["get_task", { operonId: "link003" }],
            ["query_tasks", { pathIncludes: [anglePath] }],
            ["get_relationships", { operonId: "child01" }],
            ["status", {}],
            ["validate", {}],
          ]) {
            const refusal = await read(tool, args, true);
            assert.equal(refusal.error?.details?.reasonCode, "operon_filesystem_task_link_unsupported", tool);
          }
          for (const scopePath of [undefined, anglePath]) {
            savedFilterRefused(await read("query_saved_filter", { filterSetId: dueFilter.id, scopePath }, true), "link " + scopePath);
          }
        } finally {
          await rm(angleFile);
        }
        await writeFile(configurationFile, JSON.stringify(pluginData), "utf8");
      });
    }
  });
  if (runs("runtime")) await withOperonClient({ ...options, mode: "headless-readonly", profile: "full" }, async fs => {
    const call = (name, args) => fs.callTool({ name, arguments: args });
    const mutationTarget = path.join(vault, filePath);
    const originalTarget = await readFile(mutationTarget);
    for (const [name, args] of [
      ["operon_get_timer_state", {}],
      ["operon_create_task", { dryRun: false, idempotencyKey: "operon-readonly-fixture",
        task: { source: "inline", targetPath: filePath, description: "Must not write" } }],
      ["operon_create_task", { dryRun: true, idempotencyKey: "operon-readonly-dry-run",
        task: { source: "inline", targetPath: filePath, description: "Must not plan" } }],
    ]) {
      const result = await call(name, args);
      assert.equal(result.isError, true, name);
      const payload = JSON.parse(result.content[0].text);
      assert.notEqual(payload.source, "filesystem", name);
      assert.equal(payload.error?.code, "SERVICE_UNAVAILABLE", name);
      if (name === "operon_create_task") {
        // A write without the Desktop Bridge is final: retrying cannot succeed.
        assert.equal(payload.error.details.reasonCode, "operon_filesystem_desktop_required", name);
        assert.equal(payload.error.details.retryable, false, name);
      }
    }
    assert.deepEqual(await readFile(mutationTarget), originalTarget);
    const before = await readFile(path.join(vault, notesPath));
    for (const filter of [{ unrecognized: "unexpected" }, { fieldEquals: { typo: "x" } },
      { fieldEquals: { activeTracker: "active" } }, { dates: [{ field: "due", on: "2099-01-02", unknown: true }] }]) {
      const refused = await call("operon_query_tasks", filter);
      assert.equal(refused.isError, true, JSON.stringify(refused));
      assert.equal(JSON.parse(refused.content[0].text).source, "filesystem");
    }
    assert.deepEqual(await readFile(path.join(vault, notesPath)), before);
  });

  if (runs("format") || runs("ties")) {
    const { parseOperonMarkdown, projectFilesystemConfiguration, projectFilesystemTask } =
      await import("../dist/services/operon/filesystemFormat.js");
    const cfg = projectFilesystemConfiguration(pluginData);
    const yamlEdge = parseOperonMarkdown([
      "---", "operonId: yaml001", 'taskColor: "#ff0000"', "taskIcon: ' Lucide-star '",
      "datetimeCreated: 2026-03-01", "status: [CN.Finished]", "blockedBy: 42",
      "tags: [sample, sample]", "---",
    ].join("\n"), "Edge.md", cfg);
    assert.equal(yamlEdge.unsupportedTaskSyntax, false);
    const yamlTask = projectFilesystemTask(yamlEdge.tasks[0], "Edge.md", { mtime: 0 }, cfg);
    assert.equal(yamlTask.checkbox, "done");
    assert.deepEqual(yamlTask.fields, {
      blockedBy: ["42"], datetimeCreated: "2026-03-01T00:00:01", description: "Edge",
      status: "CN.Finished", tags: ["sample", "sample"], taskColor: "ff0000", taskIcon: "star",
    });
    const inlineEdge = parseOperonMarkdown(
      "- [ ] Read #e\u0301te\u0301 #1\uFE0F\u20E3 {{operonId:: edge001}} {{dateCreated:: 2026-03-01}}" +
        " {{taskColor:: #ff0000}} {{taskIcon:: lucide-star}} {{pinned:: true}}",
      "Edge.md", cfg,
    );
    const inlineTask = projectFilesystemTask(inlineEdge.tasks[0], "Edge.md", { mtime: 0 }, cfg);
    assert.deepEqual(inlineTask.fields, {
      datetimeCreated: "2026-03-01", description: "Read", tags: ["e\u0301te\u0301", "1\uFE0F\u20E3"],
      taskColor: "ff0000", taskIcon: "star",
    });
    const storedEdges = [
      ["<ab:#tag\\>>", "Read <ab:\\>>", ["tag"], {}],
      ["\\\x60\x60a  #tag\x60 b", "Read \\\x60\x60a  #tag\x60 b", [], {}],
      ["\\\\\x60\x60a  #tag\x60 b", "Read \\\\\x60\x60a \x60 b", ["tag"], {}],
      ["\\![img #tag](url)", "Read \\!![img #tag](url)", [], {}],
      ["[Reference  #label](<a  b.md#anchor>) #outside", "Read [Reference ](<a b.md>)", ["anchor", "label", "outside"], {}],
      ['[Guide](<Weekly notes.md> "[draft [v2]](draft.md#section)") #outside',
        'Read [Guide](<Weekly notes.md> "[draft [v2]](draft.md#section)")', ["outside"], {}],
      [String.raw`[Guide](<Weekly notes.md> "\![draft [v2]](draft.md#section)") #outside`,
        String.raw`Read [Guide](<Weekly notes.md> "\!![draft [v2]](draft.md#section)")`, ["outside"], {}],
      ["[Guide](<Weekly notes.md> '[draft](draft.md#section)') #outside",
        "Read [Guide](<Weekly notes.md> '[draft](draft.md#section)')", ["outside"], {}],
      ["[Guide](<Weekly notes.md> ([draft](draft.md#section))) #outside",
        "Read [Guide](<Weekly notes.md> ([draft](draft.md#section)))", ["outside"], {}],
      ['[Guide](<Weekly notes.md> "[[Outer [[Inner]] #section]]") #outside',
        'Read [Guide](<Weekly notes.md> "[[Outer [[Inner]] #section]]")', ["outside"], {}],
      ['[Guide](<Weekly notes.md> "[[Page#heading|a  #alias]]") #outside',
        'Read [Guide](<Weekly notes.md> "[[Page#heading|a  #alias]]")', ["outside"], {}],
      [String.raw`[Guide](<Weekly notes.md> "a \"b\" \#title") #outside`,
        String.raw`Read [Guide](<Weekly notes.md> "a \"b\" \#title")`, ["outside"], {}],
      ['[Guide](<Weekly  notes.md> "tag {{progress:: 50}} #title") #outside',
        'Read [Guide](<Weekly notes.md> "tag ")', ["outside", "title"], { progress: "50" }],
      ['[Guide](<Page.md#dest> "[draft [v2]](draft.md#section)") #outside',
        'Read [Guide](<Page.md#dest> "[draft [v2]](draft.md#section)")', ["outside"], {}],
      ["{{taskGallery:: [[a.png]]; [Label](doc.pdf)}}", "Read", [],
        { taskGallery: ["\\[\\[a.png\\]\\]", "\\[Label\\](doc.pdf)"] }],
    ];
    for (const [syntax, description, tags, fields] of storedEdges) {
      const decoded = parseOperonMarkdown("- [ ] Read " + syntax + " {{operonId:: edge002}}", "Edge.md", cfg);
      assert.equal(decoded.unsupportedTaskSyntax, false, syntax);
      const task = projectFilesystemTask(decoded.tasks[0], "Edge.md", { mtime: 0 }, cfg);
      assert.deepEqual([task.description, task.tags], [description, tags], syntax);
      for (const [key, value] of Object.entries(fields)) assert.deepEqual(task.fields[key], value, key);
    }
    for (const syntax of [
      '[Guide [draft]](<Page.md#anchor>)',
      '[Guide](<Page.md#dest> ([draft](draft.md#section)))',
      '[Guide](<Weekly notes.md> "[draft [v2 [r3]]](draft.md#section)")',
      '[Guide](<Weekly notes.md "missing > #title")',
      '[Guide](<Weekly notes.md> free #title)',
      '[Guide]({{progress:: 25}}<Page.md> "[draft [v2 [r3]]](draft.md#section)")',
      '[Guide](<Weekly notes.md> [draft [v2]](draft.md#section))',
    ]) {
      const decoded = parseOperonMarkdown("- [ ] Read " + syntax + " #outside {{operonId:: edge002}}", "Edge.md", cfg);
      assert.equal(decoded.unsupportedTaskSyntax, true, syntax);
      assert.deepEqual(decoded.tasks, [], syntax);
    }
    const ambiguousGallery = parseOperonMarkdown(
      "- [ ] Read {{taskGallery:: [[photo;detail.png]]}} {{operonId:: edge002}}", "Edge.md", cfg,
    );
    assert.equal(ambiguousGallery.unsupportedTaskSyntax, true);
    const yamlShape = (values, configuration = cfg) => parseOperonMarkdown(
      "---\n" + values.join("\n") + "\n---\n", "Edge.md", configuration,
    );

    for (const titleMapping of [
      { visiblePropertyName: "title", isSystem: true },
      { visiblePropertyName: "Display name", isSystem: true },
      { visiblePropertyName: "Description", isSystem: true },
      { visiblePropertyName: "title" },
    ]) {
      const { visiblePropertyName } = titleMapping;
      const mapped = projectFilesystemConfiguration({ keyMappings: [
        { canonicalKey: "fileTaskDisplayTitle", type: "text", ...titleMapping },
        { canonicalKey: "operonId", visiblePropertyName: "Task ID", type: "text", isSystem: true },
      ] });
      const titles = ["2026", "true", "[A title]", "\n  - A title", "[[Link]]", '"2026"'];
      const projected = titles.map((value, i) => {
        const [raw] = yamlShape(["Task ID: title0" + i, visiblePropertyName + ": " + value], mapped).tasks;
        return projectFilesystemTask(raw, "Edge.md", { mtime: 0 }, mapped);
      });
      assert.deepEqual(projected.map(task => task.fields.fileTaskDisplayTitle), [
        undefined, undefined, undefined, undefined, undefined, "2026",
      ], visiblePropertyName);
      const inline = parseOperonMarkdown(
        "- [ ] Work {{Task ID:: title06}} {{" + visiblePropertyName + ":: 2026}}", "Edge.md", mapped,
      );
      assert.equal(inline.tasks[0].fields.fileTaskDisplayTitle, "2026");
      assert.equal(yamlShape(["Task ID: title07", "title: 'unclosed"], mapped).invalidFrontmatter, true);
      assert.equal(yamlShape([String.raw`"Task\x20ID": title07`, "title: 'unclosed"], mapped).invalidFrontmatter, true);
    }
    const reservedTitle = projectFilesystemConfiguration({ keyMappings: [
      { canonicalKey: "fileTaskDisplayTitle", visiblePropertyName: "tags", type: "text", isSystem: true },
    ] });
    const [tagged] = yamlShape(["operonId: title08", "tags: [sample]"], reservedTitle).tasks;
    assert.equal(tagged.fields.fileTaskDisplayTitle, undefined);
    assert.deepEqual(tagged.tags, ["sample"]);

    assert.equal(yamlShape(["title: 'unclosed"]).invalidFrontmatter, false);
    assert.equal(yamlShape(["title: 'mentions operonId in prose"]).invalidFrontmatter, false);
    assert.deepEqual(yamlShape(["title: 'unclosed"]).tasks, []);
    const malformedWithInline = parseOperonMarkdown(
      "---\ntitle: 'unclosed\n---\n- [ ] Work {{operonId:: inline1}}", "Edge.md", cfg,
    );
    assert.equal(malformedWithInline.invalidFrontmatter, false);
    assert.deepEqual(malformedWithInline.tasks.map(raw => raw.id), ["inline1"]);
    assert.equal(yamlShape(["id: &id alias01", "operonId: *id"]).invalidFrontmatter, true);
    const multiDocument = yamlShape(["operonId: yaml002", "...", "Another document"]);
    assert.equal(multiDocument.invalidFrontmatter, true);
    assert.deepEqual(multiDocument.tasks, []);

    const progress = [
      parseOperonMarkdown("- [ ] Parent {{operonId:: parent1}} {{progress:: 10}} {{progress:: 50}} {{directSubtaskCount:: 2}}", "Edge.md", cfg),
      yamlShape(["operonId: parent2", "progress: 50", "directSubtaskCount: 2"]),
    ];
    for (const decoded of progress) {
      assert.equal(decoded.unsupportedTaskSyntax, false);
      assert.equal(decoded.tasks.length, 1);
      const task = projectFilesystemTask(decoded.tasks[0], "Edge.md", { mtime: 0 }, cfg);
      assert.deepEqual([task.fields.progress, task.fields.directSubtaskCount], ["50", "2"]);
    }

    const completed = parseOperonMarkdown([
      "- [ ] No status {{operonId:: done001}} {{dateCompleted:: 2026-03-28}}",
      "- [ ] Unknown status {{operonId:: done002}} {{État:: Unknown}} {{dateCompleted:: 2026-03-28}}",
      "- [ ] Known open status {{operonId:: done003}} {{État:: CN.Planifié}} {{dateCompleted:: 2026-03-28}}",
      "- [ ] Cancelled {{operonId:: done004}} {{dateCompleted:: 2026-03-28}} {{dateCancelled:: 2026-03-29}}",
    ].join("\n"), "Edge.md", cfg).tasks;
    assert.deepEqual(completed.map(raw => projectFilesystemTask(raw, "Edge.md", { mtime: 0 }, cfg).checkbox),
      ["done", "done", "open", "cancelled"]);
    assert.deepEqual(yamlShape(["operonId: [edge002]"]).tasks, []);
    assert.deepEqual({ ...yamlShape(["operonId: edge002", "dateCreated: 2026-05-01",
      "datetimeCreated: [2026-03-01, '']", "related: 'a\\;b; c'"]).tasks[0].fields }, {
      operonId: "edge002", datetimeCreated: "2026-03-01;", related: ["a\\", "b", "c"],
    });
    const [contradictory] = parseOperonMarkdown(
      "- [x] Status controls the checkbox {{operonId:: state01}} {{État:: CN.Planifié}}",
      "Checkbox.md", cfg,
    ).tasks;
    const workflowTask = projectFilesystemTask(contradictory, "Checkbox.md", { mtime: 1 }, cfg);
    assert.equal(workflowTask.checkbox, "open", "The configured status overrides the checkbox without a completion date.");
    const ambiguousConfiguration = projectFilesystemConfiguration({ pipelines: [
      pipeline, { ...pipeline, id: "another-cn", statuses: [{ ...statuses[2], id: "other-finished" }] },
    ] });
    const [ambiguousRaw] = parseOperonMarkdown(
      "- [ ] Ambiguous {{operonId:: ambig01}} {{status:: CN.Finished}}",
      "Ambiguous.md", ambiguousConfiguration,
    ).tasks;
    const ambiguousTask = projectFilesystemTask(ambiguousRaw, "Ambiguous.md", { mtime: 1 }, ambiguousConfiguration);
    assert.deepEqual([ambiguousTask.status, ambiguousTask.pipelineId, ambiguousTask.statusId, ambiguousTask.checkbox],
      ["CN.Finished", null, null, "open"]);
    const reserved = projectFilesystemConfiguration({ keyMappings: [
      { ...mapping, isInternal: true },
      { ...mapping, canonicalKey: "reminderRules", visiblePropertyName: "Rules", isSystem: false },
    ] }).keys.slice(7);
    assert.deepEqual(reserved.map(key => key.isInternal), [false, true]);
    const source = [
      "Text with " + String.fromCharCode(96) + "%% <!--" + String.fromCharCode(96),
      "> ~~~", "> - [ ] Quoted placeholder {{operonId:: hide002}}",
      "- [ ] Retained {{operonId:: kept001}} {{priority:: pr_a}} {{directSubtaskCount:: 2}}" +
        " {{note:: first\\nsecond \\}}} {{contexts:: Alpha\\; Beta; Gamma}} {{tags:: x\\;y; other}} {{datetimeStart:: 2099-01-01T12:00}} {{datetimeEnd:: invalid}}",
      "- [x] Same level checkbox", "- Bullet", "  - [x] Nested checklist",
    ].join("\n");
    const decoded = parseOperonMarkdown(source, "Retained.md", cfg).tasks;
    assert.equal(decoded.length, 1);
    const projection = projectFilesystemTask(decoded[0], "Retained.md", { mtime: 1 }, cfg);
    assert.deepEqual(projection.fields, {
      description: "Retained", priority: "pr_a", note: "first\nsecond }", contexts: ["Alpha", "Beta", "Gamma"],
      directSubtaskCount: "2",
      datetimeStart: "2099-01-01T12:00", datetimeEnd: "invalid", tags: ["x", "y", "other"],
    });
    assert.deepEqual(projection.tags, ["other", "x", "y"]);
    assert.equal(projection.tier, "warm");
    assert.equal(projection.plainCheckboxProgress, undefined);
    const [rawFile] = parseOperonMarkdown("---\noperonId: time001\ndatetimeModified: 2020-01-02T08:00:00\n---\n- [x] Sidebar", "Clock.md", cfg).tasks;
    const oldMtime = Date.UTC(2020, 0, 1);
    const recentMtime = Date.UTC(2020, 0, 3);
    const clock = projectFilesystemTask(rawFile, "Clock.md", { mtime: recentMtime, birthtime: oldMtime }, cfg, "Europe/Paris");
    assert.equal(clock.dates.created, "2020-01-01T01:00:00");
    assert.equal(clock.dates.modified, "2020-01-03T01:00:00");
    assert.equal(clock.fields.datetimeModified, clock.dates.modified);
    assert.equal(projectFilesystemTask(rawFile, "Clock.md", { mtime: oldMtime }, cfg, "Europe/Paris").dates.modified,
      "2020-01-02T08:00:00");
    const [noStoredTime] = parseOperonMarkdown("---\noperonId: time002\n---", "Clock.md", cfg).tasks;
    assert.equal(projectFilesystemTask(noStoredTime, "Clock.md", { mtime: recentMtime }, cfg, "Europe/Paris").dates.modified,
      "2020-01-03T01:00:00");
    assert.equal(projectFilesystemTask(decoded[0], "Retained.md", { mtime: recentMtime }, cfg, "Europe/Paris").dates.modified, null);
    assert.equal(projectFilesystemTask(rawFile, "Clock.md", { mtime: 1 }, cfg).dates.created, null);
    assert.equal(clock.plainCheckboxProgress, undefined);

    if (runs("format")) {
      const { assertOracleReadFixtures } = await import("./compare-operon-read-oracle.mjs");
      await assertOracleReadFixtures();
      const fixture = JSON.parse(await readFile(new URL(
        "./native-oracle/fixtures/operon-read-filters.json", import.meta.url), "utf8"));
      const configuration = projectFilesystemConfiguration({ pipelines: fixture.pipelines, priorities: fixture.priorities });
      // The tasks as operon_query_tasks returns them.
      const projected = Object.entries(fixture.files).flatMap(([file, content]) =>
        parseOperonMarkdown(content, file, configuration).tasks
          .map(raw => filesystemTaskForRead(projectFilesystemTask(raw, file, { mtime: 1 }, configuration, fixture.timeZone))));
      const byId = new Map(projected.map(task => [task.operonId, task]));
      assert.equal(byId.size, fixture.tasks.length);
      for (const native of fixture.tasks) {
        const task = byId.get(native.operonId);
        assert.ok(task, native.operonId);
        assert.deepEqual([task.description, task.checkbox, task.tags, task.path],
          [native.description, native.checkbox, native.tags, native.path], native.operonId);
      }
      assert.deepEqual(byId.get("t000001").fields.assignees, ["Dupont, Jean", "Claude"]);
      console.log("Operon oracle: " + byId.size + " native tasks match their disk projection.");
    }

    if (runs("ties")) {
      process.env.OBSIDIAN_VAULT = vault;
      process.env.OBSIDIAN_RUNTIME_MODE = "headless-readonly";
      const { FilesystemOperonService } = await import("../dist/services/operon/filesystemService.js");
      // A file task without a stored creation date uses the creation time of direct note reads.
      const { fileCreationTimeMs } = await import("../dist/services/vaultFileService.js");
      const stats = (birthMs, ctimeMs) => ({ birthtimeNs: BigInt(birthMs) * 1_000_000n, ctimeNs: BigInt(ctimeMs) * 1_000_000n });
      assert.equal(fileCreationTimeMs(stats(-86_400_000, 5_000), "linux"), -86_400_000, "a pre-epoch birth is valid on Linux");
      assert.equal(fileCreationTimeMs(stats(0, 5_000), "linux"), 5_000, "no birth: inode change time");
      assert.equal(fileCreationTimeMs(stats(-1_000, 5_000), "darwin"), 5_000);
      assert.equal(fileCreationTimeMs(stats(0, 5_000), "win32"), 0, "Windows always reports a creation time");
      assert.equal(fileCreationTimeMs(stats(4_000, 4_000), "darwin"), 4_000, "a birth equal to ctime is kept");
      assert.equal(fileCreationTimeMs({ birthtimeNs: 1_500_000n, ctimeNs: 0n }, "darwin"), 2);
      const building = new FilesystemOperonService({
        getStats: () => ({ status: "building", freshness: "uncertain" }),
        isReady: () => false,
        getEntriesByPrefix: () => [],
      });
      // Both operon_list_tasks and operon_query_tasks use the same reader query.
      for (const input of [{ limit: 3 }, { checkboxes: ["open"], limit: 3 }]) {
        await assert.rejects(building.query(input), {
          code: "SERVICE_UNAVAILABLE", details: { reasonCode: "operon_filesystem_cache_partial", retryable: true },
        });
      }
      await assert.rejects(building.getTask({ operonId: "child01" }), error =>
        error.details.reasonCode === "operon_filesystem_cache_partial" && error.details.retryable === true);
      assert.deepEqual(await building.configurationReadiness(), { configured: true, filesystemCache: false, cacheReady: false });

      // Cache changed during read is transient (retryable: true) and its captured error provenance is never partial: false.
      {
        let prefixCalls = 0;
        const changingEntry = { path: "/Race.md", content: "- [ ] Race {{operonId:: race001}}", mtime: 1, ctime: 1, hash: "h1" };
        const racing = new FilesystemOperonService({
          getStats: () => ({ status: "ready", freshness: "observed", refreshSource: "filesystem", lastRefreshAt: 1 }),
          isReady: () => true,
          getEntriesByPrefix: () => (++prefixCalls === 1 ? [changingEntry] : []),
          getEntry: async () => changingEntry,
        });
        let raceError;
        try {
          await racing.query({ limit: 5 });
        } catch (err) {
          raceError = err;
        }
        assert.equal(raceError?.code, "SERVICE_UNAVAILABLE");
        assert.equal(raceError?.details?.reasonCode, "operon_filesystem_cache_partial");
        assert.equal(raceError?.details?.retryable, true);
        assert.equal(racing.provenance(raceError).partial, true);
        assert.equal(racing.provenance(raceError).freshness, "uncertain");
      }

      // An unreadable note refuses, retryably, only the reads whose scope can include it,
      // and validate() surfaces its path.
      {
        const openEntry = { path: "/Other/Open.md", hash: "o1", mtime: 1, ctime: 1 };
        const unreadableCache = (failedFiles, failedPaths) => new FilesystemOperonService({
          getStats: () => ({
            status: "error", freshness: "uncertain", refreshSource: "filesystem",
            lastRefreshError: "cache_refresh_incomplete", lastRefreshFailedFiles: failedFiles, lastRefreshAt: 1,
          }),
          isReady: () => false,
          getEntriesByPrefix: () => [openEntry],
          getEntry: async () => ({ ...openEntry, content: "- [ ] Open {{operonId:: open001}}" }),
          getLastRefreshFailedPaths: () => failedPaths,
        });
        const unreadable = error =>
          error.code === "SERVICE_UNAVAILABLE" &&
          error.details?.reasonCode === "operon_filesystem_note_unreadable" &&
          error.details?.retryable === true &&
          error.details?.affectedNoteCount === 1;
        const errorCache = unreadableCache(1, ["Locked.md"]);
        await assert.rejects(errorCache.query({ limit: 5 }), unreadable);
        await assert.rejects(errorCache.query({ operonIds: ["open001"] }), unreadable);
        await assert.rejects(errorCache.relationships({ operonId: "open001" }), unreadable);
        assert.deepEqual((await errorCache.query({ pathIncludes: ["Other/"] })).tasks.map(task => task.operonId), ["open001"]);
        assert.deepEqual((await errorCache.getTask({ operonId: "open001", forceRefresh: false }).catch(error => error.details)),
          { reasonCode: "operon_filesystem_note_unreadable", retryable: true, affectedNoteCount: 1 });
        // A truncated failure list cannot be compared with a scope: every read is refused.
        await assert.rejects(unreadableCache(300, ["Locked.md"]).query({ pathIncludes: ["Other/"] }), error =>
          error.details?.reasonCode === "operon_filesystem_note_unreadable" && error.details?.retryable === true &&
          error.details?.affectedNoteCount === 300);
        // A failure outside Operon's inventory (a hidden folder) affects no task read.
        assert.equal((await unreadableCache(1, [".trash/Locked.md"]).query({})).total, 1);
        const errValidate = await errorCache.validate();
        assert.equal(errValidate.ok, false);
        assert.equal(errValidate.cacheStatus, "error");
        assert.ok(errValidate.violations.some(v => v.code === "unreadable_note" && v.path === "Locked.md"));
        // The capability manifest reads the same rule: scoped reads remain only
        // when every failed note is listed and the cache was not refreshed over REST.
        assert.equal((await errorCache.configurationReadiness()).scopedReads, true);
        assert.equal((await unreadableCache(300, ["Locked.md"]).configurationReadiness()).scopedReads, false);
        // read() refuses a cache refreshed over REST, so a failed refresh after
        // a REST refresh leaves no scoped read either.
        const restCache = new FilesystemOperonService({
          getStats: () => ({
            status: "error", freshness: "uncertain", refreshSource: "rest",
            lastRefreshError: "cache_refresh_incomplete", lastRefreshFailedFiles: 1, lastRefreshAt: 1,
          }),
          isReady: () => false,
          getEntriesByPrefix: () => [openEntry],
          getEntry: async () => ({ ...openEntry, content: "- [ ] Open {{operonId:: open001}}" }),
          getLastRefreshFailedPaths: () => ["Locked.md"],
        });
        await assert.rejects(restCache.query({ pathIncludes: ["Other/"] }), error =>
          error.details?.reasonCode === "operon_filesystem_cache_source_unverified");
        assert.equal((await restCache.configurationReadiness()).scopedReads, false);
        // A refresh that lands while the probe loads the configuration files
        // cannot mix two refreshes: the failure count and the failed paths are
        // read together, after that I/O.
        for (const [before, after, expected] of [[1, 300, false], [300, 1, true]]) {
          let failedCount = before;
          const racing = new FilesystemOperonService({
            getStats: () => ({
              status: "error", freshness: "uncertain", refreshSource: "filesystem",
              lastRefreshError: "cache_refresh_incomplete", lastRefreshFailedFiles: failedCount, lastRefreshAt: 1,
            }),
            isReady: () => false,
            getEntriesByPrefix: () => [openEntry],
            getEntry: async () => ({ ...openEntry, content: "- [ ] Open {{operonId:: open001}}" }),
            getLastRefreshFailedPaths: () => ["Locked.md"],
          });
          const pluginData = racing.pluginData.bind(racing);
          racing.pluginData = async (...args) => {
            const value = await pluginData(...args);
            failedCount = after;
            return value;
          };
          assert.equal((await racing.configurationReadiness()).scopedReads, expected,
            `a refresh from ${before} to ${after} failed notes during the probe`);
        }
      }

      // Decision 3: all 19 internal stored keys stripped, custom key `progress` and unmanaged file YAML `progress` preserved,
      // and search/fieldEquals run after projection.
      {
        const customCfgData = structuredClone(pluginData);
        customCfgData.taxonomy.keyMappings.custom = [
          { canonicalKey: "progress", visiblePropertyName: "Avancement", type: "text", enabled: true, isSystem: false },
          { canonicalKey: "custom_client", visiblePropertyName: "Client", type: "text", enabled: true, isSystem: false },
        ];
        await writeFile(configurationFile, JSON.stringify(customCfgData), "utf8");
        const projEntries = [
          {
            path: "/ProjInline.md", hash: "p1", mtime: 1, ctime: 1,
            content: [
              "- [ ] Builtin stripped {{operonId:: strip01}} {{État:: CN.Planifié}}" +
                " {{progress:: 99}} {{directSubtaskCount:: 5}} {{directDoneSubtaskCount:: 2}} {{directOpenSubtaskCount:: 3}}" +
                " {{treeDescendantCount:: 8}} {{treeDoneDescendantCount:: 3}} {{treeOpenDescendantCount:: 5}}" +
                " {{repeat:: every week}} {{repeatSeriesId:: rsabc12}} {{repeatOccurrenceDate:: 2099-01-03}} {{datetimeRepeatEnd:: 2099-12-31T00:00:00}}" +
                " {{duration:: 45}} {{totalDuration:: 90}} {{totalEstimate:: 120}} {{activeTracker:: trk1}} {{trackers:: s1; s2}}" +
                " {{reminderDatetimes:: 2099-01-03T09:00:00}} {{reminderRules:: r1}} {{timezone:: Europe/Paris}} {{Client:: Acme}}",
              "- [ ] Custom progress {{operonId:: cust001}} {{État:: CN.Planifié}} {{Avancement:: Phase 2}}",
              "- [ ] Empty values {{operonId:: empty01}} {{assignees:: }} {{dateDue:: }} {{parentTask:: }} {{Client::}}",
            ].join("\n"),
          },
          {
            path: "/ProjFile.md", hash: "p2", mtime: 1, ctime: 1,
            content: "---\noperonId: filep01\nÉtat: CN.Planifié\nprogress: Phase 3\nunmanaged: KeepMe\n---\nBody\n",
          },
          {
            path: "/ProjFileInternal.md", hash: "p3", mtime: 1, ctime: 1,
            content: "---\noperonId: filep02\nrepeat: every day\nrepeatSeriesId: rsfile1\ntrackers: [a]\nduration: 5\n" +
              "timezone: Europe/Paris\nreminderRules: [x]\ndirectSubtaskCount: 2\nmine: 1\n---\n",
          },
        ];
        const projSvc = new FilesystemOperonService({
          getStats: () => ({ status: "ready", freshness: "observed", refreshSource: "filesystem", lastRefreshAt: 1 }),
          isReady: () => true,
          getEntriesByPrefix: () => projEntries,
          getEntry: async p => projEntries.find(e => e.path === p),
        });
        const strippedTask = (await projSvc.getTask({ operonId: "strip01" })).task;
        for (const hiddenKey of [
          "progress", "directSubtaskCount", "directDoneSubtaskCount", "directOpenSubtaskCount",
          "treeDescendantCount", "treeDoneDescendantCount", "treeOpenDescendantCount",
          "repeat", "repeatSeriesId", "repeatOccurrenceDate", "datetimeRepeatEnd",
          "duration", "totalDuration", "totalEstimate", "activeTracker", "trackers",
          "reminderDatetimes", "reminderRules", "timezone",
        ]) {
          assert.equal(hiddenKey in strippedTask.fields, false, `${hiddenKey} must be stripped from fields`);
        }
        assert.equal(strippedTask.fields.custom_client, "Acme");
        assert.deepEqual(strippedTask.recurrence, { repeating: true, seriesId: "rsabc12", occurrenceDate: "2099-01-03" });
        // The Bridge writes no empty string or empty list, and reports blank dates as null.
        const emptyTask = (await projSvc.getTask({ operonId: "empty01" })).task;
        assert.deepEqual(Object.keys(emptyTask.fields), ["description"]);
        assert.equal(emptyTask.dates.due, null);
        assert.equal(emptyTask.parentTask, null);
        assert.deepEqual((await projSvc.query({ operonIds: ["empty01"], fieldIncludes: { assignees: "x" } })).total, 0);
        const customTask = (await projSvc.getTask({ operonId: "cust001" })).task;
        assert.equal(customTask.fields.progress, "Phase 2", "custom canonicalKey progress must survive");
        const fileTask = (await projSvc.getTask({ operonId: "filep01", includeProperties: true })).task;
        assert.equal("progress" in fileTask.fields, false);
        // As the Bridge does, a mapping's canonical key and visible name never reach properties,
        // and internal stored keys stay out of properties too.
        assert.deepEqual(fileTask.properties, { unmanaged: "KeepMe" });
        const internalFileTask = (await projSvc.getTask({ operonId: "filep02", includeProperties: true })).task;
        assert.deepEqual(internalFileTask.properties, { mine: 1 });
        assert.deepEqual(Object.keys(internalFileTask.fields).sort(), ["datetimeModified", "description"]);
        // search runs after projection: hidden internal fields never match.
        assert.deepEqual((await projSvc.query({ sources: ["inline"], search: "99" })).tasks, []);
        assert.deepEqual((await projSvc.query({ sources: ["inline"], search: "rsabc12" })).tasks, []);
        // A filter on an internal stored key is refused rather than answered with no task.
        for (const query of [
          { fieldEquals: { repeat: "every week" } }, { fieldEquals: { repeatSeriesId: "rsabc12" } },
          { fieldEquals: { timezone: "Europe/Paris" } }, { fieldIncludes: { trackers: "s1" } },
          { fieldEquals: { reminderRules: "r1" } }, { fieldEquals: { directSubtaskCount: "5" } },
          { propertyEquals: { progress: "Phase 3" } }, { propertyEquals: { repeat: "every day" } },
        ]) {
          await assert.rejects(projSvc.query({ sources: ["inline"], ...query }), error =>
            error.details?.reasonCode === "operon_filesystem_filter_unsupported", JSON.stringify(query));
        }
        assert.deepEqual((await projSvc.query({ sources: ["inline"], fieldEquals: { progress: "Phase 2" } })).tasks.map(t => t.operonId), ["cust001"]);
        await writeFile(configurationFile, JSON.stringify(pluginData), "utf8");
      }

      // Decision 2: operon_query_tasks / operon_list_tasks break ties by operonId.localeCompare as Desktop does,
      // even when page 1 cuts a tie group whose path order opposes operonId order.
      {
        const tieEntries = [
          { path: "/DeskTie/A.md", hash: "d1", mtime: 1, ctime: 1, content: "- [ ] Tied A {{operonId:: zzzz001}} {{priority:: A}} {{dateDue:: 2099-01-10}}" },
          { path: "/DeskTie/B.md", hash: "d2", mtime: 1, ctime: 1, content: "- [ ] Tied B {{operonId:: cccc002}} {{priority:: A}} {{dateDue:: 2099-01-10}}" },
          { path: "/DeskTie/M.md", hash: "d3", mtime: 1, ctime: 1, content: "- [ ] Tied M {{operonId:: bbbb003}} {{priority:: A}} {{dateDue:: 2099-01-10}}" },
          { path: "/DeskTie/Z.md", hash: "d4", mtime: 1, ctime: 1, content: "- [ ] Tied Z {{operonId:: aaaa004}} {{priority:: A}} {{dateDue:: 2099-01-10}}" },
        ];
        const tieSvc = new FilesystemOperonService({
          getStats: () => ({ status: "ready", freshness: "observed", refreshSource: "filesystem", lastRefreshAt: 1 }),
          isReady: () => true,
          getEntriesByPrefix: () => tieEntries,
          getEntry: async p => tieEntries.find(e => e.path === p),
        });
        const tieQuery = { sort: [{ field: "priority", direction: "asc" }, { field: "due", direction: "asc" }], limit: 2 };
        const p1 = await tieSvc.query(tieQuery);
        const p2 = await tieSvc.query({ ...tieQuery, cursor: p1.nextCursor });
        assert.deepEqual(p1.tasks.map(t => t.operonId), ["aaaa004", "bbbb003"]);
        assert.deepEqual(p2.tasks.map(t => t.operonId), ["cccc002", "zzzz001"]);
      }
      // operon_query_tasks: the same tied group crosses pages with both cold
      // cache insertion orders and after SQLite reloads the metadata in path order.
      const tieFilter = { ...dueFilter, id: "fixture-ties",
        rootGroup: { logic: "all", children: [
          { fieldType: "folders", field: "folders", operator: "isInFolderTree", value: "Ties" },
        ] },
      };
      const paths = ["/Ties/A.md", "/Ties/z.md", "/Ties/e\u0301.md"];
      const tied = id => "- [ ] Fixture {{operonId:: " + id + "}} {{dateDue:: 2099-02-03}}";
      await mkdir(path.join(vault, "Ties"));
      await Promise.all([
        writeFile(configurationFile, JSON.stringify({ ...pluginData, views: { filters: {
          filterIds: [tieFilter.id], itemsById: { [tieFilter.id]: tieFilter },
        } } })),
        writeFile(path.join(vault, paths[0].slice(1)),
          ["---", "operonId: tfile01", "dateDue: 2099-02-03", "---", "", tied("tline06"),
            "", "", "", "", "", tied("tline12")].join("\n")),
        writeFile(path.join(vault, paths[1].slice(1)),
          tied("tlatin1") + "\n- [ ] Earlier {{operonId:: tearly1}} {{dateDue:: 2099-02-01}}"),
        writeFile(path.join(vault, paths[2].slice(1)), tied("tdecomp")),
      ]);
      const { VaultCacheService } = await import("../dist/services/obsidianRestAPI/vaultCache/index.js");
      const { config } = await import("../dist/config/index.js");
      const originalCacheConfig = {
        obsidianSharedCacheDbPath: config.obsidianSharedCacheDbPath,
        obsidianCacheSource: config.obsidianCacheSource,
        obsidianCacheConcurrency: config.obsidianCacheConcurrency,
      };
      Object.assign(config, { obsidianCacheSource: "filesystem", obsidianCacheConcurrency: 8 });
      // Desktop sorts the whole inventory, breaks ties by operonId.localeCompare, then cuts the page.
      const expectedPages = [["tearly1", "tdecomp"], ["tfile01", "tlatin1"], ["tline06", "tline12"]];
      const readPages = async cache => {
        const service = new FilesystemOperonService(cache);
        const pages = [];
        let cursor;
        do {
          const page = await service.query({ pathIncludes: ["Ties/"], sort: [{ field: "due", direction: "asc" }], limit: 2, cursor });
          assert.equal(page.total, 6);
          pages.push(page.tasks.map(task => task.operonId));
          assert.ok(pages.length <= 3);
          cursor = page.hasMore ? page.nextCursor : undefined;
          assert.equal(Boolean(cursor), page.hasMore);
        } while (cursor);
        return pages;
      };
      try {
        const runs = [];
        for (const [index, order] of [paths, [...paths].reverse()].entries()) {
          config.obsidianSharedCacheDbPath = path.join(root, "ties-" + index + ".sqlite");
          const cold = new VaultCacheService();
          const read = cold.readCacheRow.bind(cold);
          const turns = order.map(() => Promise.withResolvers());
          turns[0].resolve();
          let timedOut = false;
          const deadline = setTimeout(() => {
            timedOut = true;
            for (const turn of turns) turn.resolve();
          }, 10_000).unref();
          cold.readCacheRow = async (file, ...args) => {
            const row = await read(file, ...args);
            const step = order.indexOf(file);
            if (step < 0) return row;
            await turns[step].promise;
            // Let the caller insert this row before releasing the next read.
            setImmediate(() => turns[step + 1]?.resolve());
            return row;
          };
          try {
            await cold.buildVaultCache();
            assert.equal(timedOut, false, "the controlled reads all completed");
            assert.equal(cold.isReady(), true);
            const entries = cold.getEntriesByPrefix("/Ties/");
            assert.deepEqual(entries.map(entry => entry.path), order);
            runs.push(await readPages(cold));
          } finally {
            clearTimeout(deadline);
            await cold.close();
          }
        }
        const reopened = new VaultCacheService();
        try {
          assert.equal(reopened.isReady(), true);
          const entries = reopened.getEntriesByPrefix("/Ties/");
          assert.deepEqual(entries.map(entry => entry.path), [...paths].sort());
          runs.push(await readPages(reopened));
        } finally {
          await reopened.close();
        }
        assert.deepEqual(runs, [expectedPages, expectedPages, expectedPages]);

        // Without Desktop a saved filter is refused before any compilation or
        // cache read: proven, unproven, unknown operator or sort, unknown ID,
        // other Operon version, all give the same refusal.
        const unknownOperator = { ...tieFilter, id: "fixture-unknown-operator", rootGroup: { logic: "all", children: [
          { fieldType: "text", field: "description", operator: "matchesRegex", value: "ture" },
        ] } };
        const unknownSort = { ...tieFilter, id: "fixture-unknown-sort", sorts: [{ field: "directSubtaskCount", order: "asc" }] };
        const otherFilters = [unknownOperator, unknownSort,
          { ...tieFilter, id: "fixture-any", rootGroup: { logic: "any", children: tieFilter.rootGroup.children } },
          { ...tieFilter, id: "fixture-sort-priority", sorts: [{ field: "priority", order: "desc" }] },
        ];
        await writeFile(configurationFile, JSON.stringify({ ...pluginData, views: { filters: {
          filterIds: [tieFilter.id, ...otherFilters.map(filter => filter.id)],
          itemsById: Object.fromEntries([tieFilter, ...otherFilters].map(filter => [filter.id, filter])),
        } } }));
        const desktopRequired = label => error =>
          error.code === "SERVICE_UNAVAILABLE" &&
          error.details.reasonCode === "operon_filesystem_desktop_required" && error.details.retryable === false &&
          error.message === "This Operon operation requires the live Obsidian Desktop Bridge." || assert.fail(label);
        const gateCache = new VaultCacheService();
        try {
          const service = new FilesystemOperonService(gateCache);
          for (const filterSetId of [tieFilter.id, ...otherFilters.map(filter => filter.id), "absent-filter"]) {
            await assert.rejects(service.querySavedFilter({ filterSetId, forceRefresh: true }), desktopRequired(filterSetId));
          }
        } finally {
          await gateCache.close();
        }
        // The refusal never reads the cache.
        const untouched = () => assert.fail("querySavedFilter must not read the cache");
        const sealed = new FilesystemOperonService({
          getStats: untouched, isReady: untouched, getEntriesByPrefix: untouched, getEntry: untouched,
          getLastRefreshFailedPaths: untouched,
        });
        await assert.rejects(sealed.querySavedFilter({ filterSetId: unknownOperator.id, limit: 1, cursor: "0" }),
          desktopRequired("sealed cache"));
        // Malformed arguments keep their validation error.
        for (const input of [{}, { filterSetId: " " }, { filterSetId: tieFilter.id, limit: 0 }, { filterSetId: tieFilter.id, unknown: true }]) {
          await assert.rejects(sealed.querySavedFilter(input), error => error.code === "VALIDATION_ERROR", JSON.stringify(input));
        }

        const manifest = path.join(statePath, "manifest.json");
        await writeFile(manifest, JSON.stringify({ version: "4.6.1" }), "utf8");
        try {
          const cache = new VaultCacheService();
          try {
            const service = new FilesystemOperonService(cache);
            await assert.rejects(service.querySavedFilter({ filterSetId: tieFilter.id }), desktopRequired("4.6.1"));
          } finally {
            await cache.close();
          }
        } finally {
          await writeFile(manifest, JSON.stringify({ version: "4.6.0" }), "utf8");
        }
      } finally {
        Object.assign(config, originalCacheConfig);
      }

      await mkdir(path.join(vault, "Throughput"));
      await Promise.all(Array.from({ length: 240 }, (_, index) =>
        writeFile(path.join(vault, "Throughput", index + ".md"),
          "- [ ] Synthetic {{operonId:: " + String(index).padStart(7, "0") + "}}")));
      config.obsidianSharedCacheDbPath = path.join(root, "throughput.sqlite");
      config.obsidianCacheSource = "filesystem";
      const measured = new VaultCacheService();
      try {
        await measured.buildVaultCache();
        const reader = new FilesystemOperonService(measured);
        const getEntry = measured.getEntry.bind(measured);
        let noteReads = 0;
        measured.getEntry = function (file) { noteReads++; return getEntry(file); };
        const coldStart = performance.now();
        const coldPage = await reader.query({ pathIncludes: ["Throughput/"] });
        const coldMs = performance.now() - coldStart;
        const coldReads = noteReads;
        const warmStart = performance.now();
        const warmPage = await reader.query({ pathIncludes: ["Throughput/"] });
        const warmMs = performance.now() - warmStart;
        assert.equal(coldPage.total, 240);
        assert.deepEqual(warmPage.tasks, coldPage.tasks);
        assert.ok(coldReads >= 240);
        assert.equal(noteReads, coldReads, "warm parsing must reuse unchanged notes");
        console.log("Operon throughput on 240 synthetic tasks: " + JSON.stringify({
          coldMs: Math.round(coldMs), warmMs: Math.round(warmMs), coldReads, warmReads: noteReads - coldReads,
        }));
      } finally {
        await measured.close();
        Object.assign(config, originalCacheConfig);
      }

      await writeFile(configurationFile, JSON.stringify({ language: "en" }), "utf8");
      assert.deepEqual(await building.configurationReadiness(), { configured: false, degraded: true, filesystemCache: false, cacheReady: false });
      const { VaultFileService } = await import("../dist/services/vaultFileService.js");
      const sample = { path: "Synced.md", content: "---\noperonId: time003\nstatus: CN.Open\n---", mtime: recentMtime, hash: "sample" };
      const synchronized = new FilesystemOperonService({
        getStats: () => ({ status: "ready", refreshSource: "filesystem" }),
        isReady: () => true, getEntriesByPrefix: () => [sample], getEntry: () => sample,
      });
      const readBirthtime = VaultFileService.prototype.readBirthtime;
      VaultFileService.prototype.readBirthtime = async () => oldMtime;
      try {
        const degraded = await synchronized.query({});
        assert.equal(degraded.tasks[0].status, "CN.Open");
        assert.equal(degraded.tasks[0].statusId, null);
        assert.match(degraded.limitations.join("\n"), /Legacy Operon data has no pipeline list/u);
        assert.match(degraded.limitations.join("\n"), /synchronization created the local copy/u);
        // Without pipelines, statuses compares stored values and warns. IDs and
        // pipelines exist only in the settings: refused, never a misleading 0.
        for (const query of [{ statusIds: ["status0"] }, { pipelines: ["CN"] }, { pipelineIds: ["pipeline_cn"] }]) {
          await assert.rejects(synchronized.query(query), error =>
            error.details.reasonCode === "operon_filesystem_filter_unsupported", JSON.stringify(query));
        }
        for (const [value, total] of [["CN.Open", 1], ["Open", 0]]) {
          const page = await synchronized.query({ statuses: [value] });
          assert.equal(page.total, total, value);
          assert.match(page.limitations.join("\n"), /workflow configuration is unavailable/u, value);
        }
        assert.deepEqual((await synchronized.validate()).violations, []);
      } finally {
        VaultFileService.prototype.readBirthtime = readBirthtime;
      }
      await writeFile(configurationFile, JSON.stringify({ taxonomy: {}, schemaVersion: 3 }), "utf8");
      // The probe loads the configuration files with the code the reads use:
      // the reads refuse, and the probe reports the same file as invalid.
      await assert.rejects(synchronized.query({}), error =>
        error.details.reasonCode === "operon_filesystem_configuration_invalid");
      assert.deepEqual(await building.configurationReadiness(),
        { configured: false, filesystemCache: false, cacheReady: false, configurationInvalid: true });
      await rm(configurationFile);
      assert.deepEqual(await building.configurationReadiness(), { configured: false, filesystemCache: false, cacheReady: false });
      assert.equal((await synchronized.status()).ok, false);
      assert.match((await synchronized.query({})).limitations.join("\n"), /Operon data.json is absent/u);
      await assert.rejects(synchronized.query({ checkboxes: ["open"] }), error =>
        error.details.reasonCode === "operon_filesystem_filter_unsupported");
      assert.deepEqual(compareTasks(expected, expected.slice(1)), [{ operonId: "child01", fields: ["missing-in-filesystem"] }]);
    }
  }
  console.log("PASS: filesystem Operon " + phase);
} finally {
  await new Promise(resolve => live.close(resolve));
  await rm(root, { recursive: true, force: true });
}
