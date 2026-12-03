import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

// Exercise a local build. Each patched file is restored before the next test.
// Run without other consumers of the build or the test fixtures.
const campaign = "dist/services/shadowParity/campaign.js";
const compare = "dist/services/shadowParity/compare.js";
const worker = "dist/services/shadowParity/worker.js";
const receipt = "dist/services/upstreamSyncReceipt.js";
const guard = "dist/services/shadowParity/sqliteGuard.js";
const runner = "dist/services/shadowParity/runner.js";
const journal = "dist/services/shadowParity/journal.js";
const transport = "dist/mcp-server/transports/shadowTransport.js";
const inactive = "inert across";
const shapes = "only complete public shapes";
const wire = "same stdio wire bytes";
const timeout = "block cannot change";
const sqlite = "SQLite guard isolates";
const admission = "sampling, minimum gap and pause";
const lifetime = "an idle worker stays warm";
const listScope = "list inventories with unproven scope";
const permissions = "the launched worker cannot read";
const report = "the journal report never counts";
const singleMutations = [
  ["the stdio driver's clock bounds the server scan", "scripts/test-shadow-parity.mjs",
    "job = { ...job, startedAt: liveWindow.startedAt, deliveredAt: liveWindow.endedAt };", "",
    "fifty missing results"],
  ["temporal counted as engine", campaign, 'return "temporal";', 'return "engine";', "the campaign counts"],
  ["refusal counted as exact", campaign, 'return "headlessRefused";', 'return "exact";', "the campaign counts"],
  ["refusals excluded from headline", campaign, "agreementLowerBound: rate(exact)", "agreementLowerBound: exact / (sampled - headlessRefused)", "the campaign counts"],
  ["stable target errors escape attribution", compare, 'const revision = await attributeDifference(job, live, live, root);', 'const revision = { comparable: false, reason: "headless-error" };', "stable target errors"],
  ["foreign or orphan coordinator accepted", journal, 'throw new Error("Shadow coordinator from another campaign.");', "continue;", "a truncated or foreign campaign"],
  ["counts without a registration accepted", journal, 'throw new Error("Unregistered shadow coordinator counts.");', "continue;", "a truncated or foreign campaign"],
  ["queued samples discarded on close", runner, "this.stopped = true;\n        clearInterval(this.registrationTimer);",
    "this.stopped = true; this.queue.length = 0;\n        clearInterval(this.registrationTimer);", "clean close preserves"],
  ["shutdown deadline ignored", runner, "this.settings.closeBudgetMs ?? 1500", "60_000", "bounds a stalled"],
  ["abandoned samples unreported", runner, 'this.campaign.other(job.tool, "lostOnShutdown");', "", "bounds a stalled"],
  ["setup loss hidden", runner, 'this.campaign.detail(job.tool, "setup")', 'undefined', "setup failure survives"],
  ["stable files treated as unverifiable", compare, 'return { sameRevision: true };', 'return unknown("stat-error");', "revision attribution checks"],
  ["modified file treated as stable", compare, "if (liveFiles.has(file) && info.mtimeMs > job.deliveredAt)", "if (false)", "revision attribution checks"],
  ["directory link accepted as ordinary", compare, "if (!info.isDirectory())", "if (false)", "revision attribution checks"],
  ["hard link accepted as ordinary", compare, " || info.nlink !== 1", "", "revision attribution checks"],
  ["invented paths excused as temporal", compare, "if (liveFiles.has(file))", "if (true)", "two hundred search"],
  ["absent file treated as unverifiable", compare, 'if (error.code === "ENOENT" ||', 'if (false ||', "revision attribution checks"],
  ["activation flag ignored", transport, 'process.env.MCP_SHADOW_PARITY !== "true" || ', "", inactive],
  ["sample rate silently defaults to one", transport, 'Number(process.env.MCP_SHADOW_SAMPLE_RATE)', 'Number(process.env.MCP_SHADOW_SAMPLE_RATE ?? 1)', inactive],
  ["note text omitted from comparison", compare, "const copy = structuredClone(data);",
    'const copy = structuredClone(data); if (tool === "obsidian_read_note" && typeof copy.content === "string") copy.content = "";',
    "every key a replayed tool serves"],
  ["ordered results compared as sets", compare, 'if (list && !categories.has("missing")', 'if (false && list && !categories.has("missing")', shapes],
  ["missing search results accepted as empty", compare, 'if (rows(data.results, data.totalFilesFound) && typeof data.totalMatchesFound === "number")', 'if (typeof data.totalFilesFound === "number")', shapes],
  ["partial note accepted", compare, ' || object(data.provenance).partial === true', '', shapes],
  ["absent property accepted as agreement", compare, 'data.success === true && Object.hasOwn(data, "value")', 'data.success === true', shapes],
  ["inconclusive missing read counted in denominator", journal, 'record.comparable !== false && ', '', 'the journal report never counts'],
  ["timeout labeled agreement", runner, 'categories: [category], comparable: false,', 'categories: ["agreement"], comparable: undefined,', timeout],
  ["raw path written into journal", runner, 'value => authenticate("path", value)', 'value => value', wire],
  ["file SQLite construction accepted", guard, 'location !== ":memory:" || ', '', sqlite],
  ["native statement methods escape allowlist", guard, 'return allowMethods({\n                    all:', 'return Object.assign(statement, {\n                    all:', sqlite],

  // Independent review regressions.
  ["sample rate ignored", runner, "Math.random() >= this.settings.sample", "false", admission],
  ["minimum gap ignored", runner, "this.nextStart = Date.now() + this.settings.intervalMs;", "", admission],
  ["stdio delivery waits for the replay", transport, "sending = send(message, options);",
    'const early = pending.get(message.id); if (early && "result" in message) { pending.delete(message.id); lane.delivered({ ...early, live: message.result }); sending = lane.waitForIdle().then(() => send(message, options)); } else sending = send(message, options);', timeout],
  ["raw arguments written into journal", runner, "tool: job.tool, argumentsHash };", "tool: job.tool, argumentsHash: args ?? null };", wire],
  ["incomplete replay reported as agreement", worker, 'if (!liveShape || !diskShape)\n            return inconclusive("incomplete");',
    'if (!liveShape || !diskShape) return { categories: ["agreement"], paths, replica };', "an incomplete public read"],
  ["a running sync does not prevent worker startup", runner, 'if (before?.running || (separate && before?.().upstreamSync !== "current"))',
    "if (false)", "a replica requires"],
  ["pause ignored", runner, "if (!(await shadowPaused(directory)))", "if (true)", admission],
  ["REST settings passed to worker", runner, 'MCP_WRITE_MODE: "readonly",',
    'MCP_WRITE_MODE: "readonly", OBSIDIAN_API_KEY: process.env.OBSIDIAN_API_KEY, OBSIDIAN_BASE_URL: process.env.OBSIDIAN_BASE_URL,', permissions],
  ["worker granted vault writes", runner, '"--permission", "--allow-worker",',
    '"--permission", "--allow-fs-write=" + replica, "--allow-worker",', wire],
  ["cancelled HTTP body replayed", transport, 'completion === "response" && response.ok', "response.ok",
    "modern HTTP samples a completed body"],
  ["Node 24.10 activation guard removed", runner, 'typeof Reflect.get(DatabaseSync.prototype, "setAuthorizer") !== "function"',
    "false", "activation without the SQLite authorizer"],
  ["warm deadline replaced by cold deadline", runner, "warm ? this.settings.budgetMs : this.settings.coldBudgetMs",
    "this.settings.coldBudgetMs", lifetime],
  ["Bases row order ignored", compare, "const rows = data[list.field].map(list.row);",
    'const rows = data[list.field].map(list.row); if (tool === "bases_query") rows.sort((a, b) => a.id.localeCompare(b.id));', shapes],
  ["live error status ignored", compare, "error: envelope.isError === true || ", "error: ", shapes],

  // Regressions specific to the corrections.
  ["mixed list inventories admitted to replay", runner, 'if (job.tool === "obsidian_list_notes")', "if (false)", listScope],
  ["list scope reason lost at source", runner, 'inconclusive("scope", "refusal")', 'inconclusive("unavailable", "refusal")', listScope],
  ["list scope collapsed into unknown in the report", journal, '"sync", "hybrid", "scope"', '"sync", "hybrid"', listScope],
  ["legacy list agreements counted in report", journal, 'record.tool === "obsidian_list_notes" && record.comparable !== false', "false", report],
  ["project-wide read grant restored", runner, 'path.join(project, "dist"), path.join(project, "node_modules"),\n            path.join(project, "package.json"), replica',
    "project, replica", permissions],
  ["earlier idle expiry restored", runner, "const workerIdleMs = 5 * 60_000;", "const workerIdleMs = 30_000;", lifetime],
  ["idle worker never reaped", runner, "void this.stopWorker(); }, workerIdleMs", "}, workerIdleMs", lifetime],
  ["changed sync receipt accepted", runner, "before?.receiptFingerprint !== after?.receiptFingerprint ||\n            ", "", "a changed Sync receipt"],
  ["read-only sync evidence never fingerprinted", receipt, 'receiptFingerprint: createHash("sha256").update(JSON.stringify(receipt.data)).digest("hex"),',
    "", "a changed Sync receipt"],

  // Campaign registration and whole-response comparison.
  ["a killed coordinator does not block publication", campaign, '...(registered.some(entry => !entry.closedAt) ? ["unclosed-coordinators"] : []),', "",
    "registers its campaign before it samples"],
  ["a campaign without coordinators is publishable", campaign, '...(registered.length ? [] : ["no-coordinators"]),', "",
    "a coordinator whose deliveries"],
  ["save failures do not block publication", campaign, '...(saveFailures ? ["save-failures"] : []),', "", "save failure is recorded at close"],
  ["uncounted deliveries do not block publication", campaign, '...(uncountedDeliveries ? ["uncounted-deliveries"] : []),', "",
    "a coordinator whose deliveries"],
  ["an unregistered coordinator samples", runner, "if (!this.directory && (", "if (false && (", "cannot record the campaign"],
  ["a clean close is not recorded", runner, "this.campaign.snapshot(true)", "this.campaign.snapshot(false)", "clean close preserves"],
  ["off-page search fields left out", compare, "const copy = structuredClone(data);",
    'const copy = structuredClone(data); if (tool === "obsidian_global_search") { delete copy.nextPage; delete copy.alsoFoundInFiles; delete copy.alsoFoundInFilesTotal; }',
    "off-page files and the Base snapshot"],
  ["Base snapshot path and hash left out", compare, "const copy = structuredClone(data);",
    'const copy = structuredClone(data); if (tool === "bases_query" && copy.baseSnapshot) { delete copy.baseSnapshot.path; delete copy.baseSnapshot.sha256; }',
    "off-page files and the Base snapshot"],
  ["a served key left out without a reason", compare, "const copy = structuredClone(data);",
    'const copy = structuredClone(data); if (tool === "obsidian_note_links") delete copy.coverage;', "every key a replayed tool serves"],
  ["only the second search filename omitted", compare, "const copy = structuredClone(data);",
    'const copy = structuredClone(data); if (tool === "obsidian_global_search" && copy.results?.[1]) delete copy.results[1].filename;',
    "every key a replayed tool serves"],
  ["creation time omitted from search", compare, "const copy = structuredClone(data);",
    'const copy = structuredClone(data); if (tool === "obsidian_global_search") for (const item of copy.results ?? []) delete item.createdTime;',
    "every key a replayed tool serves"],
  ["search disk path omitted", compare, "const copy = structuredClone(data);",
    'const copy = structuredClone(data); for (const item of copy.results ?? []) delete item.diskPath;',
    "public response witness: disk path"],
  ["reported freshness omitted", compare, "const copy = structuredClone(data);",
    'const copy = structuredClone(data); if (copy.headlessRead) delete copy.headlessRead.freshness;',
    "public response witness: freshness"],
  ["note tags coerced to strings", compare,
    'if (Array.isArray(note.tags) && note.tags.every(tag => typeof tag === "string")) {\n            note.tags.sort();',
    'if (Array.isArray(note.tags)) {\n            note.tags = note.tags.map(String).sort();',
    "public response witness: tag type"],
  ["Base binding omitted", compare, "const copy = structuredClone(data);",
    'const copy = structuredClone(data); if (copy.baseSnapshot) delete copy.baseSnapshot.bindingFingerprint;',
    "public response witness: Base binding"],
  ["additional MCP block omitted", compare, "content: [block, ...rest]", "content: [block]",
    "public response witness: additional MCP block"],
  ["structured MCP content ignored", compare, "const { content, structuredContent, ...envelope } = object(result);",
    "const { content, structuredContent: ignored, ...envelope } = object(result); const structuredContent = undefined;",
    "public response witness: contradictory structured content"],
  ...[
    ["revision", "revision"],
    ["sourceMtime", "mtime"],
    ["sourceKind", "source kind"],
  ].map(([field, label]) => [`task ${label} omitted`, compare, "const copy = structuredClone(data);",
    `const copy = structuredClone(data); for (const task of copy.tasks ?? []) delete task.${field};`,
    `public response witness: task ${label}`]),
  ["update capability omitted", compare, "const copy = structuredClone(data);",
    'const copy = structuredClone(data); if (copy.capabilities) delete copy.capabilities.update;',
    "public response witness: task update capability"],
  ["observation timestamps accepted outside their call", compare,
    'return epochMilliseconds(value) && epochMilliseconds(start) && epochMilliseconds(end) &&\n        value >= start && value <= end;',
    'return typeof value === "number" && Number.isSafeInteger(value) && value > 0;',
    "fresh filesystem reads calibrate"],
  ["scan timestamp required to match exactly", compare, 'if (tool === "obsidian_global_search" && [a, b].every',
    'if (false && tool === "obsidian_global_search" && [a, b].every', "fresh filesystem reads calibrate"],
  ["note observation time required to match exactly", compare, 'if (tool === "obsidian_read_note" && [a, b].every',
    'if (false && tool === "obsidian_read_note" && [a, b].every', "fresh filesystem reads calibrate"],
  ["Operon refresh clocks required to match exactly", compare, 'if (tool === "operon_list_tasks" && args.forceRefresh === true',
    'if (false && tool === "operon_list_tasks" && args.forceRefresh === true', "forced Operon list reads calibrate"],
  ["Operon snapshot age accepted beyond the response", compare, '!withinObservation(refresh + age, window)',
    'false', "forced Operon list reads calibrate"],
  ["number spelling lost before comparison", compare, "const source = context?.source;", "const source = String(value);",
    "the first MCP text block compares exact decimals"],
  ["Bases use the display spelling for file stats", compare, "target = await resolveUniqueVaultDiskPath(root, relative);",
    "target = path.join(root, relative);", "Bases attribute differences using the unique physical spelling"],

  // Campaign completeness: every served call and every handed-over response.
  ["calls served before registration dropped", journal, "...(unmeasuredBeforeRegistration > 0 && { unmeasuredBeforeRegistration }),", "",
    "campaign completeness: a (process that served|read-only)"],
  ["unregistered calls do not block publication", campaign, '...(unregisteredCalls ? ["unregistered-calls"] : []),', "",
    "campaign completeness: a (process that served|read-only)"],
  ["an eligible call does not retry registration", runner, "|| !this.register())) {", "|| true)) {", "cannot hide a served call"],
  ["registration never retried on a timer", runner, "else\n                this.register();", "else\n                undefined;",
    "before it could register"],
  ["report read in a single pass", journal, "if (current.fingerprint === previous.fingerprint)", "if (true)", "never a mixed instant"],
  ["an unstable read is publishable", campaign, '...(stable ? [] : ["unstable-read"]),', "", "never a mixed instant"],
  ["a response counted only after drain", transport, 'if ("result" in message)\n                    lane.delivered({ ...job, live: message.result });\n                else\n                    lane.cancel(job.tool);',
    'void sending.then(() => "result" in message ? lane.delivered({ ...job, live: message.result }) : lane.cancel(job.tool), () => lane.cancel(job.tool));',
    "waiting for drain"],
  ["a delivery during close is dropped", runner, "if (this.sealed)\n            return this.lateDelivery(job.tool);", "if (this.stopped)\n            return;",
    "during or after close"],
  ["a delivery after the seal leaves no mark", runner, "if (this.sealed)\n            return this.lateDelivery(job.tool);", "if (this.sealed)\n            return;",
    "during or after close"],
  ["late deliveries do not block publication", campaign, '...(lateDeliveries ? ["late-deliveries"] : []),', "", "during or after close"],
];
const cases = singleMutations.map(([description, file, from, to, target]) => [description, target, [[file, from, to]]]);
// The coordinator registers on its first save instead of before sampling.
cases.push(["registration deferred to the first save", "registers its campaign before it samples", [
  [journal, 'if (!publishDurableSync(directory, "coordinator-" + coordinatorId + ".json", JSON.stringify(registration))) {',
    'globalThis.lazyRegistration = [directory, "coordinator-" + coordinatorId + ".json", JSON.stringify(registration)]; if (false) {'],
  [journal, "export async function saveCoordinatorCounts(directory, counts) {",
    "export async function saveCoordinatorCounts(directory, counts) { const lazy = globalThis.lazyRegistration; if (lazy) { globalThis.lazyRegistration = undefined; publishDurableSync(...lazy); }"],
]]);
// A pause returns before the delivery is counted, as before registration.
cases.push(["a pause erases a delivered response", "a pause after delivery cancels the replay", [
  [runner, "this.campaign.deliver(job.tool);\n        this.countsChanged = true;\n        if (this.stopped) {", "this.countsChanged = true;\n        if (this.stopped) {"],
  [runner, 'conclude(() => this.campaign.other(job.tool, "paused"));', "conclude(() => undefined);"],
  [runner, "if (await paused())\n                return;\n            if (this.stopped)\n                return this.recordShutdownLoss(job, directory);\n            const authenticate",
    "if (await paused())\n                return;\n            this.campaign.deliver(job.tool);\n            if (this.stopped)\n                return this.recordShutdownLoss(job, directory);\n            const authenticate"],
]]);
cases.push(["journal accepted in vault", "shadow state is refused inside the vault", [
  [journal, "    check(expected);\n    if (!create)", "    if (!create)"],
  [journal, "const actual = await realpath(location);\n    check(actual);\n", "const actual = await realpath(location);\n"],
  [journal, "    check(expected);\n    mkdirSync(", "    mkdirSync("],
  [journal, "const actual = realpathSync(location);\n    check(actual);\n", "const actual = realpathSync(location);\n"],
]]);
cases.push(["worker reuses the live cache database", "public parity covers properties", [
  [runner, 'OBSIDIAN_SHARED_CACHE_DB_PATH: ":memory:",', "OBSIDIAN_SHARED_CACHE_DB_PATH: config.obsidianSharedCacheDbPath,"],
  [worker, 'config.obsidianSharedCacheDbPath !== ":memory:" || ', ""],
  [guard, 'location !== ":memory:" || ', ""],
]]);
let caught = 0;
for (const [description, target, patches] of cases) {
  const originals = new Map();
  try {
    for (const [file, from, to] of patches) {
      const current = readFileSync(file, "utf8");
      if (!originals.has(file)) originals.set(file, current);
      assert.equal(current.split(from).length, 2, "Cannot target " + description);
      writeFileSync(file, current.replace(from, to), "utf8");
    }
    const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern", target, "scripts/test-shadow-parity.mjs"],
      { encoding: "utf8", timeout: 240_000, env: { ...process.env, SHADOW_MUTATION_FAST: "1" } });
    if (result.error) throw result.error;
    if (result.status !== 1 || !result.stdout.includes("ERR_ASSERTION")) {
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      throw new Error(`Mutation did not cause an assertion failure: ${description}`);
    }
    if (target.startsWith("public response witness:")) {
      assert.match(result.stdout, /expected value, got agreement/u, `Mutation must restore a false agreement: ${description}`);
    }
    if (target === "fifty missing results") {
      assert.match(result.stdout, /all fifty unchanged searches must agree/u);
    }
    caught++;
    console.log(`Caught: ${description}`);
  } finally {
    for (const [file, original] of originals) writeFileSync(file, original, "utf8");
  }
}
console.log(`Caught ${caught}/${cases.length} shadow parity mutations.`);
