
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withOperonClient, callOperon, runParity, compareTasks, compareConfigurations, groupSavedFilterTasks, parityHasUnexpectedDifferences } from "./operon-headless-parity.mjs";
import { OperonCapabilitiesSchema } from "../dist/services/operon/contract.js";

const root = await mkdtemp(path.join(tmpdir(), "test-operon-headless-"));
const vault = path.join(root, "vault");
const notesPath = "Notes\u00a0fixture.md";
const filePath = "_Operon/Synthetic project.md";
const notes = [
  "# Synthetic fixture", "",
  "    - [ ] Indented code {{operonId:: ignore5}}",
  "- [ ] Deliver #sample {{operonId:: child01}} {{État:: CN.Planifié}} {{priority:: A}} {{assignees:: Reader, Reviewer}} {{dateDue:: 2099-01-04}} {{dateScheduled:: 2099-01-03}} {{parentTask:: root001}} {{repeat:: every week}} {{repeatSeriesId:: rstest1}} {{repeatOccurrenceDate:: 2099-01-03}}",
  "  - [x] Plain checklist",
  "  - [x] Review {{operonId:: child02}} {{État:: CN.Finished}} {{dateCompleted:: 2099-01-02}} {{assignees:: Reader}} {{parentTask:: child01}} {{blockedBy:: child01}} {{related:: root001}}",
  "- [-] Drop {{operonId:: child03}} {{État:: CN.Cancelled}} {{dateCancelled:: 2099-01-02}}",
  "- [ ] Start {{operonId:: child04}} {{État:: CN.Active}} {{dateStarted:: 2099-01-02}}",
  "~~~markdown", "- [ ] Example {{operonId:: ignore1}}", "~~~",
  "<!--", "- [ ] Example {{operonId:: ignore2}}", "-->",
  "%%", "- [ ] Example {{operonId:: ignore3}}", "%%",
  "- [ ] Plain checkbox",
].join("\r\n");
const statuses = ["Open", "Planifié", "Finished", "Cancelled", "Active"].map((label, index) => ({
  id: "status" + index, label, isFinished: index === 2, isCancelled: index === 3,
  isScheduledTarget: index === 1, isTrackingTarget: index === 4,
}));
const pipeline = { id: "pipeline_cn", name: "CN", description: null, statuses };
const dueFilter = {
  id: "fixture-open", name: "Open Tasks", icon: null,
  rootGroup: { logic: "all", children: [
    { fieldType: "checkbox", field: "checkbox", operator: "isOpen" },
    { logic: "any", children: [
      { fieldType: "date", field: "dateDue", operator: "after", value: "2099-01-01" },
      { fieldType: "text", field: "description", operator: "is", value: "Synthetic project" },
    ] },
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
const groupedFilter = { ...dueFilter, id: "fixture-grouped", name: "Grouped filter", groupBy: "priority" };
const indexOrderFilter = { ...dueFilter, id: "fixture-index-order", rootGroup: { logic: "all", children: [] } };
const filters = [dueFilter, indexOrderFilter, runtimeFilter, dynamicFilter, groupedFilter];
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
    fields: { priority: "pr_a", assignees: ["Reader", "Reviewer"], dateDue: "2099-01-04", dateScheduled: "2099-01-03", parentTask: "root001",
      repeat: "every week", repeatSeriesId: "rstest1", repeatOccurrenceDate: "2099-01-03" },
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
  const filtered = indexOrder ? desktopIndexOrder : [expected[4], expected[0]];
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
    writeFile(path.join(vault, filePath), "\ufeff---\r\noperonId: root001\r\nÉtat: CN.Open\r\ntags: [project]\r\ntaskGallery: ['[[a.png]]', '[[b.png]]']\r\ndatetimeCreated: 2099-01-01T12:00:00\r\ndatetimeModified: 2099-01-01T12:00:00\r\nsample: true\r\n---\r\n", "utf8"),
    writeFile(path.join(vault, ".hidden", "Ignored.md"), "- [ ] Hidden {{operonId:: hide001}}", "utf8"),
    writeFile(path.join(vault, "Excluded", "Ignored.md"), "- [ ] Excluded {{operonId:: ignore4}}", "utf8"),
  ]);
  await new Promise((resolve, reject) => live.listen(0, "127.0.0.1", resolve).once("error", reject));
  const url = "http://127.0.0.1:" + live.address().port;
  // An empty TZ exercises the unavailable server zone on Linux with Node 22.
  const options = { vault, cache: root, timeZone: "", processTimeZone: "" };
  await assert.rejects(withOperonClient({ ...options, mode: "headless-readonly", timeZone: "Invalid/Zone" },
    async () => assert.fail("An invalid OPERON_TIMEZONE must prevent startup")), /connection closed/iu);
  await withOperonClient({ ...options, mode: "live", url, token: "synthetic-fixture" }, async liveClient => {
    const base = await liveClient.listTools();
    for (const mode of ["headless-readonly", "headless-guarded", "headless-filesystem"]) {
      const timeZone = mode === "headless-guarded" ? "Europe/Paris" : "";
      const processTimeZone = mode === "headless-readonly" ? "" : "UTC";
      await withOperonClient({ ...options, mode, timeZone, processTimeZone }, async fs => {
        const catalog = await fs.listTools();
        const readNames = [
          "operon_find_tasks", "operon_get_configuration", "operon_get_relationships", "operon_get_task",
          "operon_list_tasks", "operon_query_saved_filter", "operon_query_tasks", "operon_resolve_task", "operon_status", "operon_validate",
        ];
        const mutationNames = mode === "headless-filesystem" ? [
          "operon_create_task", "operon_update_task", "operon_transition_task",
          "operon_list_pending_recoveries", "operon_recover_mutation",
          "operon_create_periodic_task", "operon_update_periodic_scheduling", "operon_update_recurrence", "operon_relocate_task",
        ] : [];
        const names = [...readNames, ...mutationNames].sort();
        assert.deepEqual(catalog.tools.filter(item => item.name.startsWith("operon_")).map(item => item.name).sort(), names);
        for (const name of names) {
          const tool = catalog.tools.find(tool => tool.name === name);
          assert.deepEqual(tool.inputSchema, base.tools.find(tool => tool.name === name).inputSchema);
          assert.deepEqual(tool.annotations, base.tools.find(tool => tool.name === name).annotations);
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
          operon_find_tasks: { equal: 1, different: 0, unavailable: 0 },
          operon_get_relationships: { equal: 2, different: 0, unavailable: 0 },
          operon_query_saved_filter: { equal: 2, different: 0, unavailable: 3 },
          operon_query_saved_filter_determinism: { equal: 2, different: 0, unavailable: 3 },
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
        const health = await callOperon(fs, "operon_status");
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
        const finder = await read("find_tasks", { project: { mode: "tree" } });
        assert.equal(finder.result.contractVersion, 1);
        assert.equal(finder.result.rows.find(row => row.task.identity.operonId === "root001").treeTaskCount, 2);
        const relations = await read("get_relationships", { operonId: "child01", depth: 2 });
        assert.ok(relations.result.relationships.derived.some(edge => edge.kind === "blocking" && edge.targetOperonId === "child02"));
        assert.equal(relations.result.tasks.find(task => task.identity.operonId === "child01").sourceRevision.contentDigest,
          createHash("sha256").update("\ufeff" + notes).digest("hex"));
        const saved = await read("query_saved_filter", { filterSetId: dueFilter.id, scopePath: notesPath });
        assert.deepEqual(saved.tasks.map(task => task.operonId), ["child01"]);
        const firstSaved = await read("query_saved_filter", { filterSetId: dueFilter.id, limit: 1 });
        assert.deepEqual(firstSaved.tasks.map(task => task.operonId), ["root001"]);
        const lastSaved = await read("query_saved_filter", { filterSetId: dueFilter.id, limit: 1, cursor: firstSaved.nextCursor });
        assert.deepEqual(lastSaved.tasks.map(task => task.operonId), ["child01"]);
        for (const filter of [dynamicFilter, groupedFilter]) {
          const refusedFilter = await read("query_saved_filter", { filterSetId: filter.id }, true);
          assert.equal(refusedFilter.error.details.reasonCode, "operon_filesystem_filter_unsupported");
        }
        const refused = await read("query_saved_filter", { filterSetId: runtimeFilter.id }, true);
        assert.equal(refused.source, "filesystem");
        assert.match(JSON.stringify(refused), /operon_filesystem_filter_unsupported/u);
        assert.deepEqual((await read("validate")).summary, { P0: 0, P1: 0, P2: 0 });
        const first = await read("find_tasks", { limit: 1 });
        assert.ok(first.result.page.nextCursor);
        const siblingRevision = (await read("get_task", { operonId: "child02" })).task.revision;
        await writeFile(path.join(vault, notesPath), notes.replace("Deliver #sample", "Deliver revised #sample"), "utf8");
        const update = await read("list_tasks", { forceRefresh: true });
        assert.equal(update.tasks.find(task => task.operonId === "child01").description, "Deliver revised");
        assert.equal(update.tasks.find(task => task.operonId === "child02").revision, siblingRevision);
        const cursorRefusal = await read("find_tasks", { limit: 1, cursor: first.result.page.nextCursor }, true);
        assert.match(JSON.stringify(cursorRefusal), /VALIDATION_ERROR/u);
        const staleFilterCursor = await read("query_saved_filter", { filterSetId: dueFilter.id, limit: 1, cursor: firstSaved.nextCursor }, true);
        assert.equal(staleFilterCursor.error.code, "VALIDATION_ERROR");
        const invalidStatus = path.join(vault, "Invalid.md");
        await writeFile(invalidStatus, "- [ ] Invalid status {{operonId:: wrong01}} {{status:: Open}}", "utf8");
        const invalid = await read("validate", { forceRefresh: true });
        assert.ok(invalid.violations.some(violation => violation.code === "unknown_workflow_status" && violation.operonId === "wrong01"));
        await rm(invalidStatus);
        await rm(path.join(vault, notesPath));
        assert.equal((await read("list_tasks", { forceRefresh: true })).total, 1);
        await writeFile(path.join(vault, "Duplicate.md"), "- [ ] Duplicate {{operonId:: root001}}", "utf8");
        assert.equal((await read("validate", { forceRefresh: true })).summary.P0, 1);
        const duplicate = await read("get_task", { operonId: "root001" }, true);
        assert.equal(duplicate.error.details.reasonCode, "operon_filesystem_duplicate_id");
        await rm(path.join(vault, "Duplicate.md"));
        await writeFile(configurationFile, JSON.stringify({ language: "en", pipelines: [
          { ...pipeline, statuses: statuses.map(status => ({ ...status, id: "legacy-" + status.id })) },
        ], keyMappings: [mapping] }), "utf8");
        assert.equal((await read("get_task", { operonId: "root001", forceRefresh: true })).task.statusId, "legacy-status0");
        await writeFile(configurationFile, JSON.stringify(pluginData), "utf8");
        await writeFile(path.join(vault, notesPath), "\ufeff" + notes, "utf8");
      });
    }
  });
  await withOperonClient({ ...options, mode: "headless-readonly", profile: "full" }, async fs => {
    const refused = await callOperon(fs, "operon_get_timer_state", {}, true);
    assert.equal(refused.source, "filesystem");
    assert.equal(refused.error.details.reasonCode, "operon_filesystem_live_required");
  });

  const { parseOperonMarkdown, projectFilesystemConfiguration, projectFilesystemTask } =
    await import("../dist/services/operon/filesystemFormat.js");
  const cfg = projectFilesystemConfiguration(pluginData);
  const reserved = projectFilesystemConfiguration({ keyMappings: [
    { ...mapping, isInternal: true },
    { ...mapping, canonicalKey: "reminderRules", visiblePropertyName: "Rules", isSystem: false },
  ] }).keys.slice(7);
  assert.deepEqual(reserved.map(key => key.isInternal), [false, true]);
  const source = [
    "Text with " + String.fromCharCode(96) + "%% <!--" + String.fromCharCode(96),
    "> ~~~", "> - [ ] Quoted placeholder {{operonId:: hide002}}",
    "- [ ] Retained {{operonId:: kept001}} {{priority:: pr_a}} {{progress:: 50}} {{directSubtaskCount:: 2}}" +
      " {{note:: first\\nsecond \\}}} {{contexts:: Alpha\\; Beta; Gamma}} {{tags:: x\\;y; other}} {{datetimeStart:: 2099-01-01T12:00}} {{datetimeEnd:: invalid}}",
    "- [x] Same level checkbox", "- Bullet", "  - [x] Nested checklist",
  ].join("\n");
  const decoded = parseOperonMarkdown(source, "Retained.md", cfg).tasks;
  assert.equal(decoded.length, 1);
  const projection = projectFilesystemTask(decoded[0], "Retained.md", { mtime: 1 }, cfg);
  assert.deepEqual(projection.fields, {
    description: "Retained", priority: "pr_a", note: "first\nsecond }", contexts: ["Alpha; Beta", "Gamma"],
    datetimeStart: "2099-01-01T12:00", tags: ["x;y", "other"],
  });
  assert.deepEqual(projection.tags, ["other", "x;y"]);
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
  const { compareSavedFilterIdentity, compileSavedFilter, compileSavedFilterOrder } = await import("../dist/services/operon/filesystemFilters.js");
  const filterSpec = (condition, sorts = []) => ({ rootGroup: { logic: "all", children: [condition] }, sorts });
  const folders = compileSavedFilter(filterSpec(
    { fieldType: "folders", field: "folders", operator: "isInFolderTree", value: "\\Program\\ACTIVE\\" },
    [{ field: "folders", order: "asc" }, { field: "description", order: "asc" }]), null, cfg, new Date());
  const alpha = { ...clock, description: "Zulu", path: "Team/Program/Active/Alpha/Task.md" };
  const beta = { ...clock, description: "Alpha", path: "Team/Program/Active/Beta/Task.md" };
  assert.deepEqual([alpha, { ...clock, path: "Team/Program/Inactive/Task.md" }, beta]
    .filter(folders.predicate).sort(folders.compare), [beta, alpha]);
  const noFolderOrder = compileSavedFilter(filterSpec(
    { fieldType: "folders", field: "folders", operator: "isInFolderTree", value: "Active" },
    [{ field: "folders", order: "asc" }]), null, cfg, new Date());
  assert.deepEqual([beta, alpha].sort(noFolderOrder.compare), [beta, alpha]);

  const statusTask = status => ({ ...clock, fields: { status } });
  const emptyStatus = statusTask(" ");
  const unconfigured10 = statusTask("Other.10");
  const unconfigured2 = statusTask("Other.2");
  const openStatus = statusTask("CN.Open");
  const activeStatus = statusTask("CN.Active");
  const statusTasks = [emptyStatus, unconfigured10, activeStatus, unconfigured2, openStatus];
  const byStatus = order => compileSavedFilter({
    rootGroup: { logic: "all", children: [] }, sorts: [{ field: "status", order }],
  }, null, cfg, new Date()).compare;
  assert.deepEqual([...statusTasks].sort(byStatus("asc")), [openStatus, activeStatus, unconfigured2, unconfigured10, emptyStatus]);
  assert.deepEqual([...statusTasks].sort(byStatus("desc")), [activeStatus, openStatus, unconfigured10, unconfigured2, emptyStatus]);
  const compareDue = compileSavedFilterOrder(dueFilter, cfg);
  const groups = groupSavedFilterTasks(desktopIndexOrder, compareDue);
  assert.deepEqual(groups, [["child02", "child03", "child04", "root001"], ["child01"]]);
  assert.notDeepEqual(groupSavedFilterTasks([expected[0], ...desktopIndexOrder.slice(0, -1)], compareDue), groups);
  assert.notDeepEqual(groupSavedFilterTasks(desktopIndexOrder.slice(1), compareDue), groups);
  const compareFullOrder = (a, b) => compareDue(a, b) || compareSavedFilterIdentity(a, b);
  for (const line of [null, 4]) {
    const nfc = { ...clock, path: "Caf\u00e9.md", line, operonId: "dup0001" };
    const nfd = { ...nfc, path: "Cafe\u0301.md" };
    for (const tasks of [[nfc, nfd], [nfd, nfc]]) {
      assert.deepEqual(tasks.sort(compareFullOrder).map(task => task.path), [nfd.path, nfc.path]);
    }
  }
  // The raw spelling only participates after the Operon ID.
  const sameLine = { ...clock, line: 6, path: "e\u0301.md", operonId: "ident02" };
  const anotherId = { ...sameLine, path: "\u00e9.md", operonId: "ident01" };
  assert.equal(compareSavedFilterIdentity(sameLine, anotherId), 1);
  assert.equal(compareSavedFilterIdentity(anotherId, sameLine), -1);

  const witnessPaths = ["a.md", "B.md", "\u00e9.md", "e\u0301x.md", "z.md"];
  const witness = Array.from({ length: 60 }, (_, i) => ({
    ...clock, path: witnessPaths[i % witnessPaths.length], line: i % 3 ? 1 + (i % 7) : null,
    operonId: "id" + i, fields: { dateDue: i % 4 ? "2099-01-0" + (i % 2 + 1) : "" },
  }));
  const ordered = [...witness].sort(compareFullOrder);
  const orderedIds = ordered.map(task => task.operonId);
  assert.deepEqual([...new Set(ordered.map(task => task.fields.dateDue))], ["", "2099-01-01", "2099-01-02"]);
  let seed = 260;
  for (let permutation = 0; permutation < 200; permutation++) {
    const shuffled = [...witness];
    for (let i = shuffled.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = Math.floor(seed / 0x100000000 * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    assert.deepEqual(shuffled.sort(compareFullOrder).map(task => task.operonId), orderedIds);
  }
  const week = filterSpec({ fieldType: "date", field: "dateDue", operator: "thisWeek" });
  const midnight = new Date("2026-01-04T23:30:00Z");
  const monday = { ...clock, fields: { dateDue: "2026-01-05" } };
  const sunday = { ...clock, fields: { dateDue: "2026-01-04" } };
  const inWeek = zone => compileSavedFilter(week, null, cfg, midnight, zone).predicate;
  assert.deepEqual([sunday, monday].map(inWeek("Europe/Paris")), [false, true]);
  assert.deepEqual([sunday, monday].map(inWeek("UTC")), [true, false]);

  process.env.OBSIDIAN_VAULT = vault;
  process.env.OBSIDIAN_RUNTIME_MODE = "headless-readonly";
  const { FilesystemOperonService } = await import("../dist/services/operon/filesystemService.js");
  const building = new FilesystemOperonService({
    getStats: () => ({ status: "building", freshness: "uncertain" }),
    isReady: () => false,
    getMetadataGeneration: () => 0,
    getEntriesByPrefix: () => [],
  });
  const partial = await building.query({});
  assert.equal(partial.partial, true);
  assert.equal(partial.source, "filesystem");
  await assert.rejects(building.getTask({ operonId: "child01" }), error =>
    error.details.reasonCode === "operon_filesystem_cache_partial");
  assert.deepEqual(await building.configurationReadiness(), { configured: true });
  // The same tied group crosses pages with both cold cache insertion orders
  // and after SQLite reloads the metadata in path order.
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
  const expectedPages = [["tearly1", "tfile01"], ["tline06", "tline12"], ["tlatin1", "tdecomp"]];
  const readPages = async cache => {
    const service = new FilesystemOperonService(cache);
    const pages = [];
    let cursor;
    do {
      const page = await service.querySavedFilter({ filterSetId: tieFilter.id, limit: 2, cursor });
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
        assert.deepEqual(entries.map(entry => entry.diskPath ?? entry.path), order);
        assert.deepEqual(entries.map(entry => entry.path), order.map(file => file.normalize("NFC")));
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
      assert.deepEqual(entries.map(entry => entry.diskPath ?? entry.path), [...paths].sort());
      assert.deepEqual(entries.map(entry => entry.path), [...paths].sort().map(file => file.normalize("NFC")));
      runs.push(await readPages(reopened));
    } finally {
      await reopened.close();
    }
    assert.deepEqual(runs, [expectedPages, expectedPages, expectedPages]);
  } finally {
    Object.assign(config, originalCacheConfig);
  }

  await writeFile(configurationFile, JSON.stringify({ language: "en" }), "utf8");
  assert.deepEqual(await building.configurationReadiness(), { configured: false, degraded: true });
  const { VaultFileService } = await import("../dist/services/vaultFileService.js");
  const sample = { path: "Synced.md", content: "---\noperonId: time003\nstatus: CN.Open\n---", mtime: recentMtime, hash: "sample" };
  const synchronized = new FilesystemOperonService({
    getStats: () => ({ status: "ready" }),
    getMetadataGeneration: () => 0,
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
    assert.deepEqual((await synchronized.validate()).violations, []);
  } finally {
    VaultFileService.prototype.readBirthtime = readBirthtime;
  }
  await writeFile(configurationFile, JSON.stringify({ taxonomy: {}, schemaVersion: 3 }), "utf8");
  await assert.rejects(building.configurationReadiness(), error =>
    error.details.reasonCode === "operon_filesystem_configuration_invalid");
  await rm(configurationFile);
  assert.deepEqual(await building.configurationReadiness(), { configured: false });
  assert.deepEqual(compareTasks(expected, expected.slice(1)), [{ operonId: "child01", fields: ["missing-in-filesystem"] }]);
  console.log("PASS: filesystem Operon transport, exact schemas, synthetic REST parity, saved filters, relationships and cache edits");
} finally {
  await new Promise(resolve => live.close(resolve));
  await rm(root, { recursive: true, force: true });
}
