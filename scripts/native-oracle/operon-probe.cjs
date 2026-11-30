const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function bounded(action, label) {
  let timer;
  try {
    return await Promise.race([action, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out")), 2200);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function probe(oracle, { timeZone, instant, cases, filters, workflows, creates }) {
  const { app } = oracle;
  await app.plugins.enablePlugin("operon");
  const plugin = app.plugins.getPlugin("operon");
  if (plugin?.manifest.version !== "4.6.0" || Intl.DateTimeFormat().resolvedOptions().timeZone !== timeZone) {
    throw Object.assign(new Error("Operon or the configured time zone did not load"), { captureReason: "operon-not-loaded" });
  }
  const fixtureIds = ["blank01", ...cases.map(scenario => scenario.id)];
  const fixturesReady = () => fixtureIds.every(id => plugin.indexer?.getTask(id));
  for (let i = 0; i < 150 && !fixturesReady(); i++) {
    if (i === 30 && (workflows || cases.some(scenario => scenario.destination))) await plugin.indexer.fullReindex();
    await wait(100);
  }
  if (!fixturesReady()) throw Object.assign(new Error("Native indexing did not settle"), { captureReason: "operon-index-not-ready" });
  const pipelines = plugin.settings.pipelines;
  const statuses = pipelines.find(row => row.name === "Project").statuses;
  const { priorities, defaultPriority, defaultPipelineName } = plugin.settings;
  const capture = { version: plugin.manifest.version, timeZone, instant, pipelines, priorities, defaultPriority, defaultPipelineName,
    cases: [], filters: [] };
  const result = (outcome, reason) => ({ outcome, ...(reason ? { reason } : {}) });

  async function mutate(scenario, task) {
    const { path, id, fields, operation = "update", status } = scenario;
    const at = scenario.instant ?? instant;
    if (operation === "skip-recurrence") {
      await plugin.updateTaskRepeatSkips(id, scenario.seriesId, scenario.skips);
      return result("committed");
    }
    const recurrence = operation === "update-recurrence";
    let destinationLine = scenario.destinationLine ?? 2;
    if (operation === "relocate-inline" && scenario.destination) {
      const placement = await plugin.agentRuntimeContextBridge.provider.getPlacementCandidates(
        { mode: "lines", filePath: scenario.destination }, 20);
      if (!placement.ok) return result(placement.error.code, placement.error.reason);
      const candidate = placement.value.lines[0];
      if (!candidate) return result("no-blank-line");
      destinationLine = candidate.locator.lineNumber;
    }
    const spec = operation === "transition"
      ? { operation, targetStatusId: statuses.find(row => row.label === status)?.id,
        expectedStatusId: statuses.find(row => "Project." + row.label === task.fieldValues.status)?.id }
      : operation === "relocate-inline"
        ? { operation, destination: { locator: { representation: "inline", filePath: scenario.destination ?? "Move.md", lineNumber: destinationLine }, mustBeBlank: true } }
        : { operation, ...(recurrence ? { scope: "this-and-following" } : {}), changes: Object.entries(fields).map(([field, value]) => {
          const valueType = field === "estimate" ? "number" : Array.isArray(value) ? "list"
            : field.startsWith("datetime") ? "datetime" : field.startsWith("date") ? "date" : "text";
          return value === null ? { operation: "clear", field, valueType } : { field, valueType, value };
        }) };
    const relocation = operation === "relocate-inline";
    const request = { contractVersion: 1, requestId: id, clientInstanceId: "native-oracle",
      idempotencyKey: id, kind: "mutation-preview", capability: relocation ? "tasks.inline.relocate.preview" : recurrence ? "tasks.recurrence.preview" : "tasks." + operation + ".preview",
      mutationKind: relocation ? "task.inline-relocate" : recurrence ? "task.recurrence" : "task." + operation, target: { operonId: id, locator: scenario.source === "file"
        ? { representation: "file", filePath: path }
        : { representation: "inline", filePath: path, lineNumber: 2 } }, spec,
      authorization: { basis: "user-explicit-request" } };
    const prepared = await plugin.prepareAgentRuntimeTaskMutation(request, at);
    if (!prepared.ok) return result(prepared.code ?? "prepare-failed", prepared.reason);
    const plan = prepared.prepared ?? prepared.value ?? prepared;
    if (relocation || recurrence) {
      const { ports } = plugin.agentRuntimeMutationGateway;
      const request = { plan: { ...plan, spec: plan.sealedSpec ?? spec, mutationKind: recurrence ? "task.recurrence" : "task.inline-relocate" } };
      const transaction = await ports.prepareMutationTransaction(request, plan, at);
      if (!transaction.ok) return result(transaction.code, transaction.reason);
      const response = await ports.commitMutationTransaction(request, plan, at, transaction, async () => {});
      return result(response.status, response.reason);
    }
    const response = await plugin.commitAgentRuntimeTaskMutation(plan.sealedSpec ?? spec, plan, at);
    return result(response.status, response.reason);
  }

  const NativeDate = window.Date;
  let clock = instant;
  if (workflows || cases.some(scenario => scenario.seriesId)) window.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return NativeDate.parse(clock); }
  };
  try {
    for (const scenario of cases) {
      const before = await app.vault.adapter.read(scenario.path);
      try {
        const task = plugin.indexer.getTask(scenario.id);
        clock = scenario.instant ?? instant;
        const seriesPath = ".obsidian/plugins/operon/state/repeat-series.json";
        if (scenario.emptyRegistry) {
          await app.vault.adapter.write(seriesPath, JSON.stringify({ version: 5, series: {} }, null, "\t"));
          await plugin.storage.repeatSeries.load();
        }
        if (scenario.operation === "update-recurrence" || scenario.name === "complete-registered" || scenario.register) {
          clock = "2026-03-20T10:00:00.000Z";
          try {
            await plugin.recurrenceService.ensureSeriesEntry(task, scenario.seriesId);
            if (scenario.baselineSkips) await plugin.storage.repeatSeries.updateSkipDates(scenario.seriesId, scenario.baselineSkips, "2026-03-20T11:00:00");
          } finally { clock = scenario.instant ?? instant; }
        }
        const seriesDisk = async () => (await app.vault.adapter.exists(seriesPath)) ? await app.vault.adapter.read(seriesPath) : null;
        const seriesBefore = scenario.seriesId && plugin.storage.repeatSeries.getEntry(scenario.seriesId);
        const registryBefore = scenario.seriesId && await seriesDisk();
        const outcome = task ? await bounded(mutate(scenario, task), scenario.name) : result("missing-task");
        capture.cases.push({ name: scenario.name, before, ...outcome, after: await app.vault.adapter.read(scenario.path) });
        if (scenario.operation === "relocate-inline") capture.cases.at(-1).destination = await app.vault.adapter.read(scenario.destination ?? "Move.md");
        if (scenario.seriesId) {
          const record = capture.cases.at(-1);
          record.series = { before: seriesBefore ?? null, after: plugin.storage.repeatSeries.getEntry(scenario.seriesId) ?? null };
          record.registry = { before: registryBefore, after: await seriesDisk() };
        }
      } catch (error) {
        capture.cases.push({ name: scenario.name, before, ...result("probe-error", error.message) });
      }
    }

  } finally {
    window.Date = NativeDate;
  }

  const fields = [
    { kind: "datetime", field: "datetimeStart", value: "2026-03-29T23:30:00" },
    { kind: "number", field: "estimate", value: 7200 },
  ];
  const item = { itemRef: "create", description: "Created slot", tags: [],
    statusId: statuses.find(row => row.label === "Planned").id, fields };
  if (cases.some(scenario => scenario.name === "spring") || workflows) {
    if (!workflows) try {
      const { ports } = plugin.agentRuntimeMutationGateway;
      const spec = { operation: "create", items: [{ ...item, target: { representation: "inline", mode: "exact-path", filePath: "Create.md" } }] };
      const prepared = await ports.prepareCreation("create", spec, new Map([["create", "created"]]),
        instant, new Set(["create"]), new Map(), {});
      if (!prepared.ok) throw new Error(prepared.reason);
      const transaction = await ports.prepareCreationTransaction(prepared, instant);
      if (!transaction.ok) throw new Error(transaction.reason);
      const receipt = await ports.commitCreationTransaction(prepared, instant, transaction, async () => {});
      capture.create = { outcome: receipt.status, after: await app.vault.adapter.read("Create.md") };
    } catch (error) {
      capture.create = result("probe-error", error.message);
    }

    const daily = app.internalPlugins.getPluginById("daily-notes");
    if (!daily.enabled) await daily.enable();
    if (workflows) Object.assign(plugin.settings, { manageDailyNotesWithOperon: true, dailyNoteFormat: "YYYY-MM-DD",
      dailyNoteFolder: "", dailyNoteTemplate: "", createDailyNotesAsOperonTask: false, inlineTaskHeading: "New Todo",
      inlineTaskDailyNoteAddStartDate: false, inlineTaskDailyNoteAddScheduledDate: false });
    Object.assign(plugin.settings, { manageWeeklyNotesWithOperon: true, weeklyNoteFormat: "YYYY-MM-DD",
      weeklyNoteFolder: "", weeklyNoteTemplate: "", createWeeklyNotesAsOperonTask: false });
    capture.periodic = [];
    for (const periodicKind of ["daily", "weekly"]) {
      const target = { representation: "inline", mode: "periodic-note", periodicKind,
        ...(periodicKind === "daily" ? { routeDate: "2026-03-29" } : {}) };
      const spec = { operation: "create", items: [{ ...item, target }] };
      const record = { periodicKind };
      try {
        const prepared = await plugin.prepareAgentRuntimePeriodicCreation(periodicKind, spec, instant);
        if (!prepared.ok) Object.assign(record, result(prepared.code, prepared.reason));
        else {
          const transaction = await plugin.prepareAgentRuntimeIdentityGraphSteps(prepared.preparation, instant);
          if (!transaction.ok) Object.assign(record, result("prepare-failed", transaction.reason));
          else {
            const { ports } = plugin.agentRuntimeMutationGateway;
            const receipt = await ports.commitCreationTransaction(prepared.preparation, instant, transaction, async () => {});
            record.outcome = receipt.status;
            record.sources = await Promise.all(transaction.steps.filter(step => step.resourceKind === "task-source").map(async step => ({
              path: step.resourceKey, before: step.before.content, after: await app.vault.adapter.read(step.resourceKey),
            })));
          }
        }
      } catch (error) {
        Object.assign(record, result("probe-error", error.message));
      }
      capture.periodic.push(record);
    }
  }

  capture.creates = [];
  for (const create of creates ?? []) {
    const filePath = "Create-" + create.id + ".md";
    try {
      const { ports } = plugin.agentRuntimeMutationGateway;
      const one = { itemRef: "create", description: create.description ?? "Created slot", tags: [],
        ...(create.status ? { statusId: statuses.find(row => row.label === create.status).id } : {}), fields: create.fields };
      const spec = { operation: "create", items: [{ ...one, target: { representation: "inline", mode: "exact-path", filePath } }] };
      const prepared = await ports.prepareCreation("create", spec, new Map([["create", "crea" + String(capture.creates.length).padStart(3, "0")]]),
        instant, new Set(["create"]), new Map(), {});
      if (!prepared.ok) { capture.creates.push({ id: create.id, outcome: prepared.code ?? "prepare-failed", reason: prepared.reason }); continue; }
      const transaction = await ports.prepareCreationTransaction(prepared, instant);
      if (!transaction.ok) { capture.creates.push({ id: create.id, outcome: transaction.code ?? "transaction-failed", reason: transaction.reason }); continue; }
      const receipt = await ports.commitCreationTransaction(prepared, instant, transaction, async () => {});
      capture.creates.push({ id: create.id, outcome: receipt.status, after: await app.vault.adapter.read(filePath) });
    } catch (error) {
      capture.creates.push({ id: create.id, outcome: "probe-error", reason: error.message });
    }
  }

  // Use the same native index and saved-filter evaluator as the runtime hook.
  for (let i = 0; i < 40; i++) {
    const indexed = capture.cases.every((row, index) => row.outcome !== "committed" || row.before === row.after ||
      plugin.indexer.getTask(cases[index].id)?.fieldValues.datetimeModified ===
        /(?:datetimeModified:: |datetimeModified: )([0-9T:-]+)/u.exec(row.after)?.[1]);
    if (indexed) break;
    await wait(100);
  }
  for (const filter of filters) {
    try {
      plugin.settings.filterSets.push({ name: filter.id, matchLogic: "all", ...filter });
      const response = plugin.evaluateAgentRuntimeSavedFilter({ filterSetId: filter.id });
      capture.filters.push({ id: filter.id, ids: response.ok ? response.tasks.map(task => task.operonId) : [], ok: response.ok });
    } catch (error) {
      capture.filters.push({ id: filter.id, ok: false, reason: error.message });
    }
  }
  return capture;
};
