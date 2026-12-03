import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { isolatedStateDirectory } from "./test-support/isolated-state.mjs";
import path from "node:path";
import { instrumentFingerprint, qualificationKeyPath, signQualification } from "../dist/services/shadowParity/qualification.js";
import { readFileSync, writeFileSync } from "node:fs";

// Exercise a local build. Each mutation is rebuilt from the original emitted
// bytes and restored before the next test. Run without other dist consumers.
const campaign = "dist/services/shadowParity/campaign.js";
const compare = "dist/services/shadowParity/compare.js";
const worker = "dist/services/shadowParity/worker.js";
const receipt = "dist/services/upstreamSyncReceipt.js";
const guard = "dist/services/shadowParity/sqliteGuard.js";
const runner = "dist/services/shadowParity/runner.js";
const journal = "dist/services/shadowParity/journal.js";
const transport = "dist/mcp-server/transports/shadowTransport.js";
const identity = "dist/services/shadowParity/servingIdentity.js";
const targetClient = "dist/services/shadowParity/targetClient.js";
const qualification = "dist/services/shadowParity/qualification.js";
const interrogates = "the instrument interrogates the serving target";
const incident = "after a timeout, a restart or an outage";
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
  ["temporal counted as engine", campaign, 'return "temporal";', 'return "engine";', "the campaign counts"],
  ["refusal counted as exact", campaign, 'return "headlessRefused";', 'return "exact";', "the campaign counts"],
  ["refusals excluded from headline", campaign, "agreementLowerBound: rate(exact)", "agreementLowerBound: exact / (sampled - headlessRefused)", "the campaign counts"],
  ["stable target errors escape attribution", compare, 'const revision = await attributeDifference(job, live, live, root);', 'const revision = { comparable: false, reason: "headless-error" };', "stable target errors"],
  ["handpicked frontmatter replaces production registration", "dist/mcp-server/server.js",
    "await registerVaultReads(server, obsidianService, vaultCacheService)",
    'replayReads ? await (await import("./tools/obsidianGetFrontmatterTool/registration.js")).registerObsidianGetFrontmatterTool(server) : await registerVaultReads(server, obsidianService, vaultCacheService)',
    "worker follows the guarded"],
  ["startup ignores a single changed read setting", runner,
    "requireSameIdentity(identity, await new ShadowRunner({ ...settings, probe: true }).probeIdentity());",
    "await new ShadowRunner({ ...settings, probe: true }).probeIdentity();", "qualification rejects a one-setting"],
  ["different initial states pooled", journal, 'const key = registration.targetFingerprint ?? "legacy";',
    'const key = registration.targetFingerprint ? "pooled" : "legacy";', "different initial states"],
  ["shared registration loses cache services", "dist/services/shadowParity/replayTarget.js",
    "createMcpServerInstance(undefined, cache,", "createMcpServerInstance(undefined, undefined,", "worker follows the guarded"],
  ["unverified cache treated as empty", worker, 'target.initialState.cache !== "empty"', "false", "different initial states"],
  ["foreign or orphan coordinator accepted", journal, 'throw new Error("Shadow coordinator from another campaign.");', "continue;", "a truncated or foreign campaign"],
  ["counts without a registration accepted", journal, 'throw new Error("Unregistered shadow coordinator counts.");', "continue;", "a truncated or foreign campaign"],
  ["queued samples discarded on close", runner, "this.reservations.clear();", "this.queue.length = 0; this.reservations.clear();", "clean close preserves"],
  ["shutdown deadline ignored", runner, "this.settings.closeBudgetMs ?? 1500", "60_000", "bounds a stalled"],
  ["abandoned samples unreported", runner, 'this.campaign.other(job.tool, "lostOnShutdown");', "", "bounds a stalled"],
  ["setup loss hidden", runner, 'this.campaign.detail(job.tool, "setup")', 'undefined', "setup failure survives"],
  ["stable files treated as unverifiable", compare, 'return { sameRevision: true };', 'return unknown("stat-error");', "revision attribution checks"],
  ["modified file treated as stable", compare, "if (liveFiles.has(file) && info.mtimeMs > job.deliveredAt)", "if (false)", "revision attribution checks"],
  ["directory link accepted as ordinary", compare, "if (!info.isDirectory())", "if (false)", "revision attribution checks"],
  ["hard link accepted as ordinary", compare, " || info.nlink !== 1", "", "revision attribution checks"],
  ["invented paths excused as temporal", compare, "if (liveFiles.has(file))", "if (true)", "two hundred search"],
  ["absent file treated as unverifiable", compare, 'if (error.code === "ENOENT")', 'if (false)', "revision attribution checks"],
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
  ["mixed list inventories admitted to replay", runner, 'if (job.tool === "obsidian_list_notes" && !this.remote)', "if (false)", listScope],
  ["mixed list inventories counted as comparable on the target", runner, 'return inc("scope", "refusal");', ";", "only read tools reach the target"],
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

  // Target measurement (independent review of the target runtime).
  ["target answers replaced by the local replay", runner, "this.remote ? await this.measureTarget(job, root, replica, this.remote)", "false ? null", interrogates],
  ["target code digest ignored", identity, "if (a.codeDigest !== b.codeDigest)", "if (false)", "different code at the same version"],
  ["time zone difference masked", identity, "if (tz.process !== observed.timezone.process || tz.offsets.join() !== observed.timezone.offsets.join())", "if (false)", "time zones:"],
  ["locale difference masked", identity, "if (locale.format !== observed.locale.format || locale.collation !== observed.locale.collation)", "if (false)", "locales and vaults"],
  ["different vault accepted", identity, "if (expected.vault && (expected.vault.pathsDigest !== observed.vault?.pathsDigest))", "if (false)", "locales and vaults"],
  ["identity not checked after a target call", runner, "const verdict = await this.verifyServing(remote);", 'const verdict = "same";', incident],
  ["target restart not detected", runner, "if (observed.serving.bootId !== this.bootId) {", "if (false) {", incident],
  ["separate copy excused without proof", compare, "if (job.replicaRoot !== undefined)", "if (false)", "a separate copy"],
  ["identical copy not counted wrong", compare, 'return differs ? unknown("replica-revision") : { sameRevision: true };', 'return unknown("replica-revision");', "a separate copy"],
  ["hand-written qualification accepted", qualification, "await verifySignature(report);", "", "qualification rejects a one-setting"],
  // Campaign registration and whole-response comparison.
  ["a killed coordinator does not block publication", campaign, '...(registered.some(entry => !entry.closedAt) ? ["unclosed-coordinators"] : []),', "",
    "registers its campaign before it samples"],
  ["a campaign without coordinators is publishable", campaign, '...(registered.length ? [] : ["no-coordinators"]),', "",
    "a coordinator whose deliveries"],
  ["save failures do not block publication", campaign, '...(saveFailures ? ["save-failures"] : []),', "", "save failure is recorded at close"],
  ["uncounted deliveries do not block publication", campaign, '...(uncountedDeliveries ? ["uncounted-deliveries"] : []),', "",
    "a coordinator whose deliveries"],
  ["an unregistered coordinator samples", runner, "if (!this.directory) {\n            this.unmeasured++;", "if (false) {\n            this.unmeasured++;",
    "cannot record the campaign"],
  ["a clean close is not recorded", runner, "this.campaign.snapshot(true)", "this.campaign.snapshot(false)", "clean close preserves"],
  ["off-page search fields left out", compare, "const copy = structuredClone(data);",
    'const copy = structuredClone(data); if (tool === "obsidian_global_search") { delete copy.nextPage; delete copy.alsoFoundInFiles; delete copy.alsoFoundInFilesTotal; }',
    "off-page files and the Base snapshot"],
  ["Base snapshot path and hash left out", compare, "const copy = structuredClone(data);",
    'const copy = structuredClone(data); if (tool === "bases_query" && copy.baseSnapshot) { delete copy.baseSnapshot.path; delete copy.baseSnapshot.sha256; }',
    "off-page files and the Base snapshot"],
  ["a served key left out without a reason", compare, "const copy = structuredClone(data);",
    'const copy = structuredClone(data); if (tool === "obsidian_note_links") delete copy.coverage;', "every key a replayed tool serves"],
  // "a field served by one backend compared" (Operon snapshotSchemaVersion) is
  // retired here: a fresh guarded target has no Operon snapshot and refuses
  // Operon reads, so no replayed Operon response exists to witness it.
  ["an exclusion without a reason", compare, '"Ranking flag that only the filesystem search emits. The result order is compared."', '""',
    "every key a replayed tool serves"],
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
  [runner, "this.campaign.deliver(job.tool);\n        this.countsChanged = true;\n        this.queue.push", "this.countsChanged = true;\n        this.queue.push"],
  [runner, 'conclude(() => this.campaign.other(job.tool, "paused"));', "conclude(() => undefined);"],
  [runner, "if (await paused())\n                return;\n            if (this.stopped)\n                return this.recordShutdownLoss(job, directory);\n            if (this.priorCacheHistory",
    "if (await paused())\n                return;\n            this.campaign.deliver(job.tool);\n            if (this.stopped)\n                return this.recordShutdownLoss(job, directory);\n            if (this.priorCacheHistory"],
]]);
cases.push(["journal accepted in vault", "shadow state is refused inside the vault", [
  [journal, "    check(expected);\n    if (!create)", "    if (!create)"],
  [journal, "const actual = await realpath(location);\n    check(actual);\n", "const actual = await realpath(location);\n"],
  [journal, "    check(expected);\n    mkdirSync(", "    mkdirSync("],
  [journal, "const actual = realpathSync(location);\n    check(actual);\n", "const actual = realpathSync(location);\n"],
]]);
cases.push(["worker reuses the live cache database", "worker follows the guarded", [
  [runner, 'OBSIDIAN_SHARED_CACHE_DB_PATH: ":memory:",', "OBSIDIAN_SHARED_CACHE_DB_PATH: config.obsidianSharedCacheDbPath,"],
  [worker, 'config.obsidianSharedCacheDbPath !== ":memory:" || ', ""],
  [guard, 'location !== ":memory:" || ', ""],
]]);
cases.push(["write tool sent to the target", "only read tools reach the target", [
  [targetClient, "if (!shadowTools.has(tool))\n            throw new ShadowTargetRefusal(tool);", ""],
  [targetClient, "if (!targetReadTools.has(tool))\n            throw new ShadowTargetRefusal(tool);", ""],
]]);
// Calibrate pristine code once. Each mutation gets this synthetic receipt
// rebound to the mutated build so the startup build check cannot kill an
// unrelated mutant before its own behavioral witness runs.
const receiptFile = path.join(isolatedStateDirectory, "mutation-qualification.json");
const baseline = spawnSync(process.execPath, ["scripts/qualify-shadow-parity.mjs", "--report", receiptFile], { encoding: "utf8" });
assert.equal(baseline.status, 0, baseline.stderr);
const proof = JSON.parse(readFileSync(receiptFile, "utf8"));
const witness = target => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern", target, "scripts/test-shadow-parity.mjs"],
  { encoding: "utf8", timeout: 240_000, env: { ...process.env, SHADOW_MUTATION_FAST: "1", SHADOW_TEST_MUTATION_RECEIPT: receiptFile } });
// Every witness must pass on pristine code in this exact mode. Otherwise a
// mutant could be "caught" by a failure unrelated to the mutation.
for (const target of new Set(cases.map(([, target]) => target))) {
  const result = witness(target);
  if (result.error) throw result.error;
  if (result.status !== 0 || !/^# pass [1-9]/mu.test(result.stdout)) {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    throw new Error(`Witness fails on pristine code: ${target}`);
  }
}
console.log("All witnesses pass on pristine code.");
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
    const rebound = { ...proof, instrument: await instrumentFingerprint() };
    rebound.signature = await signQualification(rebound, qualificationKeyPath());
    writeFileSync(receiptFile, JSON.stringify(rebound));
    const result = witness(target);
    if (result.error) throw result.error;
    if (result.status !== 1 || !result.stdout.includes("ERR_ASSERTION")) {
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      throw new Error(`Mutation did not cause an assertion failure: ${description}`);
    }
    caught++;
    console.log(`Caught: ${description}`);
  } finally {
    for (const [file, original] of originals) writeFileSync(file, original, "utf8");
  }
}
console.log(`Caught ${caught}/${cases.length} shadow parity mutations.`);
