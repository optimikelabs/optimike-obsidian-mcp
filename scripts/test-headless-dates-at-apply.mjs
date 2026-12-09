import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

// Dates of a governed write without Obsidian (decision of 2 December 2026): creation and modification take the
// time of the application, the plan seals everything else, and the application refuses any other difference.
//   node scripts/test-headless-dates-at-apply.mjs [--only=U1,L1]
// U*: the date functions (any platform). L*: the real server over MCP stdio, its write worker and the real save
// journal, on a synthetic vault (Linux only: the replacement needs the renameat2 exchange).
const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = argument("only")?.split(",");
const wanted = name => !only || only.includes(name);
const linux = process.platform === "linux";

const scratch = await realpath(await mkdtemp(path.join(process.env.OPTIMIKE_TEST_SCRATCH ?? os.tmpdir(), "dates-at-apply-")));
const state = path.join(scratch, "state");
process.env.LOCALAPPDATA = state;
process.env.XDG_STATE_HOME = state;
process.env.OPTIMIKE_TEST_HEADLESS_LOCK_ROOT = path.join(scratch, "lock-root");
process.env.NODE_ENV = "test";
process.env.TZ = "UTC";
const { Client } = await import("@modelcontextprotocol/client");
const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
const { syncVaultBinding } = await import("../dist/services/syncVaultBinding.js");
const { vaultIdentity } = await import("../dist/services/operations/filesystemVaultIdentity.js");
const dates = await import("../dist/services/operations/filesystemDatePolicy.js");
const { operationDigest } = await import("../dist/services/operations/contract.js");
const { attemptKey, ObsidianNoteReplaceJournal, ObsidianNoteReplaceConcurrencyError } = await import("../dist/services/operations/obsidianNoteReplaceJournal.js");
const { createFilesystemWriteAuthority, defaultFilesystemAuthorityStateDirectory } = await import("../dist/services/operations/headlessWriteAuthority.js");

const repository = fileURLToPath(new URL("..", import.meta.url));
const entry = path.join(repository, "dist", "index.js");
const plugin = path.join(repository, "plugins", "optimike-save-journal");
const localRequire = createRequire(import.meta.url);
const { openJournal } = localRequire(path.join(plugin, "store.cjs"));
const { openReader } = localRequire(path.join(plugin, "reader.cjs"));
const vault = path.join(scratch, "vault");
const receipt = path.join(scratch, "receipt.json");
const staging = path.join(scratch, "staging");
const saveJournal = path.join(scratch, "r3");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
// Controlled clock (docs/testing.md, rule 6): the server and its worker load clock.mjs, whose Date.now is the real
// time plus an offset this test writes to clock.json. The test advances it between a plan and its application, never
// by waiting; `clock()` is the same time on this side.
const clockModule = path.join(scratch, "clock.mjs");
const clockControl = path.join(scratch, "clock.json");
let offset = 0;
const clock = () => Date.now() + offset;
const advance = async ms => { offset += ms; await writeFile(clockControl, JSON.stringify({ offset })); };
let sequence = 0;
const key = label => `dates-${label}-${process.pid}-${++sequence}`;
const outcomes = [];

/** The policy the server reads from the vault below (all notes managed, body hash, seconds, 5 s between saves). */
const fdm = { enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
  dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "", hashTrackingMode: "body", minSecondsBetweenSaves: 5,
  enableContentHashCheck: true, trackExcalidraw: true };
const policy = { keys: ["created_at", "updated_at"], fdm, managed: () => true, digest: "test" };
const stamp = epoch => new Date(epoch).toISOString().slice(0, 19);
const field = (content, name) => new RegExp(`^${name}: (.*)$`, "mu").exec(content)?.[1];
/** The epoch of a timestamp written at the second: it lies in [start rounded down, end]. */
const within = (value, start, end, label) => {
  const epoch = Date.parse(value + "Z");
  assert.ok(epoch >= Math.floor(start / 1000) * 1000 && epoch <= end, `${label}: ${value} not within ${stamp(start)}..${stamp(end)}`);
  return epoch;
};

async function check(name, run) {
  if (!wanted(name.split(" ")[0])) return;
  try {
    const skipped = await run() === "skipped";
    outcomes.push({ name, ok: true, skipped });
    console.log((skipped ? "SKIPPED " : "PASS ") + name);
  } catch (error) {
    outcomes.push({ name, ok: false });
    console.log("FAIL " + name + "\n" + (error.stack ?? error));
    process.exitCode = 1;
  }
}

const env = overrides => ({
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault,
  OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_API_KEY: "", OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
  OBSIDIAN_SYNC_HEARTBEAT_FILE: receipt, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-replace,note-create",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-replace,note-create",
  OBSIDIAN_HEADLESS_CREATE_PROTECTION: "unprotected-lab", OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: staging,
  OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: saveJournal,
  OPTIMIKE_VAULT_TIMEZONE: "UTC", TZ: "UTC", NODE_ENV: "test",
  MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off", MCP_TOOL_PROFILE: "full",
  MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "error", SEMANTIC_SEARCH_PREWARM: "false",
  LOCALAPPDATA: state, XDG_STATE_HOME: state, OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: path.join(scratch, "lock-root"),
  TMP: scratch, TEMP: scratch, TMPDIR: scratch,
  OPTIMIKE_TEST_CLOCK_CONTROL: clockControl,
  NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(clockModule).href].filter(Boolean).join(" "),
  ...overrides,
});

async function server(overrides = {}) {
  let diagnostics = "";
  const variables = { ...process.env, ...env(overrides) };
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: scratch, env: variables, stderr: "pipe" });
  transport.stderr?.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-16384); });
  const client = new Client({ name: "synthetic-dates-at-apply", version: "1" });
  await client.connect(transport);
  return { client, diagnostics: () => diagnostics, close: async () => { await client.close().catch(() => {}); } };
}
async function call(instance, name, args) {
  const result = await instance.client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? "";
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { error: Boolean(result.isError), body };
}
async function freshReceipt(overrides = {}) {
  const now = clock();
  const iso = epoch => new Date(epoch).toISOString();
  await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(now - 1_000), state: "ok", lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) },
    ...overrides }));
}
const note = relative => readFile(path.join(vault, relative), "utf8");

/** The server's plan journal, read (or, to slip a change in, written) outside the server. */
async function planRow(operationId, change) {
  const { DatabaseSync } = await import("node:sqlite");
  const file = (await readdir(state, { recursive: true })).find(name => name.endsWith(".markdown-plans"));
  const db = new DatabaseSync(path.join(state, file));
  try {
    const row = db.prepare("SELECT payload_json FROM obsidian_note_replace_plans WHERE operation_id = ?").get(operationId);
    const plan = JSON.parse(row.payload_json);
    if (change) {
      const next = change(plan);
      db.prepare("UPDATE obsidian_note_replace_plans SET payload_json = ? WHERE operation_id = ?").run(JSON.stringify(next), operationId);
      return next;
    }
    return plan;
  } finally { db.close(); }
}
const idOf = planned => planned.planRef.split(":").at(-1);
/** The write worker's row of one application attempt of a plan (read only): a replacement's phase, a creation's state
 * and verdict. Attempt 0 is the first one; each later one has its own row. */
async function workerRow(kind, operationId, attempt = 0) {
  const { DatabaseSync } = await import("node:sqlite");
  const authority = createFilesystemWriteAuthority(vault, defaultFilesystemAuthorityStateDirectory());
  const id = operationDigest({ [kind === "create" ? "headlessNoteCreate" : "headlessNoteReplace"]: operationId,
    binding: authority.binding, ...(attempt ? { attempt } : {}) });
  const db = new DatabaseSync(authority.journal, { readOnly: true });
  try {
    return kind === "create"
      ? db.prepare("SELECT state, verdict FROM headless_note_creations WHERE id = ?").get(id)
      : db.prepare("SELECT phase FROM headless_file_operations WHERE id = ?").get(id);
  } finally { db.close(); }
}
/** The save journal's prepared copy of a plan identifier (its state, its bytes' SHA-256), or null. */
const prepared = planId => {
  const journal = openJournal({ root: saveJournal, vault, syncRoots: [] });
  try { return journal.preparedStatus(planId); } finally { journal.close(); }
};
/** The publications the save journal asks a person to verify, for the identifiers of one plan's attempts. */
const toVerify = operationId => {
  const journal = openJournal({ root: saveJournal, vault, syncRoots: [] });
  try { return journal.publicationsToVerify().filter(item => item.planId.split("~")[0] === operationId); } finally { journal.close(); }
};
const restore = hash => {
  const journal = openJournal({ root: saveJournal, vault, syncRoots: [] });
  const reader = openReader(journal.directory);
  try { return reader.restore(hash).toString("utf8"); } catch { return undefined; } finally { reader.close(); journal.close(); }
};

const before = "---\ncreated_at: 2026-01-01T00:00:00\nupdated_at: 2026-01-02T00:00:00\ntitle: Before\n---\nBefore.\n";
const requested = body => `---\ncreated_at: 2026-01-01T00:00:00\nupdated_at: 2026-01-02T00:00:00\ntitle: After\n---\n${body}\n`;

/** A note with known bytes, then a sealed replacement of it; the plan's call window. */
async function replacementPlan(instance, relative, current, next) {
  await writeFile(path.join(vault, relative), current);
  await freshReceipt();
  const id = key(path.basename(relative, ".md"));
  const start = clock();
  const planned = await call(instance, "obsidian_note_replace_plan", { path: relative, idempotencyKey: id, nextContent: next, expectedBeforeSha256: sha(current) });
  const end = clock();
  assert.ok(planned.body.planRef, JSON.stringify(planned.body));
  return { planned: planned.body, id, start, end };
}
async function applyReplacement(instance, planned, id, receiptOverrides) {
  await freshReceipt(receiptOverrides);
  const start = clock();
  const answer = await call(instance, "obsidian_note_replace_apply", { planRef: planned.planRef, idempotencyKey: id });
  return { answer: answer.body, start, end: clock() };
}

try {
  // ---- U: the date functions ----
  await check("U1 application: the modification takes the application time, the creation is kept, nothing else changes", () => {
    const sealed = requested("Body.").replace("2026-01-02T00:00:00", "2026-03-01T10:00:00");
    const now = Date.parse("2026-03-01T10:00:07Z");
    const { content, set } = dates.applyFilesystemDates(policy, "Allowed/U1.md", sealed, now, { content: before, birthtimeMs: 1 });
    assert.equal(field(content, "updated_at"), "2026-03-01T10:00:07");
    assert.equal(field(content, "created_at"), "2026-01-01T00:00:00");
    assert.deepEqual(set, ["updated_at"]);
    assert.equal(dates.describeDateRewrite(policy, sealed, content).unchangedOtherwise, true);
    assert.equal(dates.undatedSha256(policy, content), dates.undatedSha256(policy, sealed));
    assert.notEqual(dates.undatedSha256(policy, content.replace("Body.", "Other.")), dates.undatedSha256(policy, sealed), "the body is sealed");
    assert.notEqual(dates.undatedSha256(policy, content.replace("title: After", "title: Other")), dates.undatedSha256(policy, sealed),
      "another property is sealed");
  });
  await check("U2 application: a missing creation field is added (file birth time), the modification takes the application time", () => {
    const current = "---\nupdated_at: 2026-01-02T00:00:00\n---\nBefore.\n";
    const sealed = "---\nupdated_at: 2026-03-01T10:00:00\ncreated_at: 2025-12-31T00:00:00\n---\nAfter.\n";
    const { content, set } = dates.applyFilesystemDates(policy, "Allowed/U2.md", sealed, Date.parse("2026-03-01T10:00:09Z"),
      { content: current, birthtimeMs: Date.parse("2025-12-31T00:00:00Z") });
    assert.equal(field(content, "created_at"), "2025-12-31T00:00:00");
    assert.equal(field(content, "updated_at"), "2026-03-01T10:00:09");
    assert.deepEqual(set.sort(), ["created_at", "updated_at"]);
  });
  await check("U3 application of a creation: both fields take the application time", () => {
    const sealed = "---\ntitle: New\nupdated_at: 2026-03-01T10:00:00\ncreated_at: 2026-03-01T10:00:00\n---\nNew.\n";
    const { content } = dates.applyFilesystemDates(policy, "Allowed/U3.md", sealed, Date.parse("2026-03-01T10:00:04Z"));
    assert.equal(field(content, "created_at"), "2026-03-01T10:00:04");
    assert.equal(field(content, "updated_at"), "2026-03-01T10:00:04");
    assert.equal(dates.describeDateRewrite(policy, sealed, content).unchangedOtherwise, true);
  });
  await check("U4 application: the save interval and the body hash are judged at the application", () => {
    const current = "---\ncreated_at: 2026-01-01T00:00:00\nupdated_at: 2026-03-01T10:00:00\n---\nBefore.\n";
    const sealed = current.replace("Before.", "After.");
    assert.deepEqual(dates.applyFilesystemDates(policy, "Allowed/U4.md", sealed, Date.parse("2026-03-01T10:00:04Z"),
      { content: current, birthtimeMs: 1 }).set, [], "within minSecondsBetweenSaves");
    assert.deepEqual(dates.applyFilesystemDates(policy, "Allowed/U4.md", sealed, Date.parse("2026-03-01T10:00:06Z"),
      { content: current, birthtimeMs: 1 }).set, ["updated_at"], "the interval elapsed between plan and application");
    assert.deepEqual(dates.applyFilesystemDates(policy, "Allowed/U4.md", current, Date.parse("2026-03-01T11:00:00Z"),
      { content: current, birthtimeMs: 1 }).set, [], "same body: not a modification in body mode");
  });
  await check("U5 the applied receipt compares the requested content with the published bytes", () => {
    const req = requested("Body.");
    const sealed = req.replace("2026-01-02T00:00:00", "2026-03-01T10:00:00");
    const published = req.replace("2026-01-02T00:00:00", "2026-03-01T10:00:07");
    const sealedRewrite = dates.describeDateRewrite(policy, req, sealed);
    const applied = dates.describeAppliedDates(policy, sealedRewrite, sealed, published, before);
    assert.deepEqual(applied, { requestedSha256: sha(req), resultSha256: sha(published), rewrittenFields: ["updated_at"], unchangedOtherwise: true });
    assert.equal(dates.describeAppliedDates(policy, sealedRewrite, sealed, published.replace("Body.", "Other."), before).unchangedOtherwise, false);
    assert.deepEqual(dates.describeAppliedDates(policy, sealedRewrite, sealed, published, "").rewrittenFields, ["created_at", "updated_at"],
      "a creation requested no date field");
  });

  await check("U6 no date value comes from the preview: a field not set now keeps the note's entry, a set one its value", () => {
    const note = "---\ncreated_at: 2026-01-01T00:00:00\nupdated_at: 2026-03-01T10:00:00\n---\nBefore.\n";
    const published = "---\ncreated_at: 2026-01-01T00:00:00\nupdated_at: 2026-03-01T10:00:09\n---\nAfter.\n";
    const values = { updated_at: "2026-03-01T10:00:09" };
    assert.equal(dates.datesMatchApplication(policy, published, note, values), true);
    assert.equal(dates.datesMatchApplication(policy, published.replace("2026-01-01", "1999-09-09"), note, values), false, "creation changed");
    assert.equal(dates.datesMatchApplication(policy, published.replace("created_at: 2026-01-01T00:00:00\n", ""), note, values), false,
      "creation removed");
    assert.equal(dates.datesMatchApplication(policy, published.replace("10:00:09", "10:00:05"), note, {}), false,
      "a modification not set now keeps the note's value");
    assert.equal(dates.datesMatchApplication(policy, published.replace("10:00:09", "10:00:00"), note, {}), true);
    assert.equal(dates.datesMatchApplication(policy, published.replace("10:00:09", "10:00:00"), note, values), false, "not the value set now");
    assert.equal(dates.datesMatchApplication(policy, "---\ncreated_at: 2026-03-01T10:00:09\nupdated_at: 2026-03-01T10:00:09\n---\nNew.\n", "",
      { created_at: "2026-03-01T10:00:09", updated_at: "2026-03-01T10:00:09" }), true, "a creation sets both");
    assert.equal(dates.datesMatchApplication(policy, "---\ncreated_at: 1999-09-09T09:09:09\n---\nNew.\n", "", {}), false,
      "a creation has no date the application did not set");
  });
  await check("U7 the bytes to publish are recorded once per attempt, on a plan still planned", () => {
    const journal = new ObsidianNoteReplaceJournal(path.join(scratch, "u7-plans.sqlite"));
    try {
      const plan = journal.create({ idempotencyKey: "u7", requestDigest: sha("u7"), path: "Allowed/U7.md", beforeSha256: sha("Before.\n"),
        afterSha256: sha("After.\n"), nextContent: "After.\n", bindingFingerprint: sha("vault") });
      const dated = { sealedSha256: sha("After.\n"), stampedAt: new Date().toISOString(),
        dateRewrite: { requestedSha256: sha("After.\n"), resultSha256: sha("After!\n"), rewrittenFields: [], unchangedOtherwise: false } };
      const recorded = journal.recordAppliedDates(plan.operationId, "none", "After!\n", sha("After!\n"), dated);
      assert.equal(recorded.afterSha256, sha("After!\n"));
      assert.equal(attemptKey(recorded), "0:live");
      assert.throws(() => journal.recordAppliedDates(plan.operationId, "none", "Again.\n", sha("Again.\n"), dated), ObsidianNoteReplaceConcurrencyError,
        "a second record of the same attempt is refused");
      assert.throws(() => journal.recordAppliedDates(plan.operationId, "0:live", "Again.\n", sha("Again.\n"), { ...dated, attempt: 1 }),
        ObsidianNoteReplaceConcurrencyError, "a live attempt is never dated over");
      assert.equal(journal.get(plan.operationId).nextContent, "After!\n", "the first record stands");
      // The next attempt records its own bytes once the earlier one is retired, on a plan still planned.
      assert.throws(() => journal.retireAttempt(plan.operationId, "none"), ObsidianNoteReplaceConcurrencyError, "retire checks the attempt");
      const retired = journal.retireAttempt(plan.operationId, "0:live");
      assert.equal(attemptKey(retired), "0:retired");
      assert.throws(() => journal.admitAttempt(plan.operationId, "0:live"), ObsidianNoteReplaceConcurrencyError, "a retired attempt is never admitted");
      assert.throws(() => journal.admitAttempt(plan.operationId, "0:retired"), ObsidianNoteReplaceConcurrencyError, "a retired attempt is never admitted");
      assert.throws(() => journal.recordAppliedDates(plan.operationId, "0:retired", "Again.\n", sha("Again.\n"), { ...dated, attempt: 2 }),
        ObsidianNoteReplaceConcurrencyError, "an attempt is never skipped");
      const again = journal.recordAppliedDates(plan.operationId, "0:retired", "Again.\n", sha("Again.\n"), { ...dated, attempt: 1 });
      assert.equal(again.nextContent, "Again.\n");
      assert.equal(again.headlessDates.attempt, 1);
      assert.equal(again.headlessDates.sealedSha256, dated.sealedSha256, "the sealed bytes stay those of the plan");
      // Admission checks the attempt too: an apply that read attempt 0 can no longer admit the plan.
      assert.throws(() => journal.admitAttempt(plan.operationId, "0:live"), ObsidianNoteReplaceConcurrencyError, "a stale attempt is never admitted");
      const admitted = journal.admitAttempt(plan.operationId, "1:live");
      assert.equal(admitted.status, "applying");
      assert.equal(admitted.headlessDates.admitted, true);
      assert.throws(() => journal.retireAttempt(plan.operationId, "1:live"), ObsidianNoteReplaceConcurrencyError, "an admitted attempt is never retired");
      const other = journal.create({ idempotencyKey: "u7b", requestDigest: sha("u7b"), path: "Allowed/U7b.md", beforeSha256: sha("Before.\n"),
        afterSha256: sha("After.\n"), nextContent: "After.\n", bindingFingerprint: sha("vault") });
      journal.transition(other.operationId, ["planned"], "rejected", "test");
      assert.throws(() => journal.recordAppliedDates(other.operationId, "none", "After!\n", sha("After!\n"), dated), ObsidianNoteReplaceConcurrencyError,
        "only a planned plan records");
    } finally { journal.close(); }
  });

  // ---- L: the real server (Linux) ----
  // Loaded by the server and its worker (NODE_OPTIONS): Date.now is the real time plus the offset of clock.json.
  await writeFile(clockModule, `import { readFileSync } from "node:fs";
const real = Date.now.bind(Date), file = process.env.OPTIMIKE_TEST_CLOCK_CONTROL;
Date.now = () => { let offset = 0; try { offset = JSON.parse(readFileSync(file, "utf8")).offset ?? 0; } catch {} return real() + offset; };
`);
  await writeFile(clockControl, JSON.stringify({ offset }));
  await mkdir(path.join(vault, "Allowed"), { recursive: true });
  await mkdir(path.join(vault, ".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
  await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify(fdm));
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  await writeFile(path.join(vault, ".optimike-headless-test-vault"), vaultIdentity(vault) + "\n");
  await mkdir(staging, { recursive: true });
  await mkdir(saveJournal, { recursive: true });
  await freshReceipt();
  const linuxOnly = () => (linux ? undefined : "skipped");

  await check("L1 replacement: plan, clock +60 s, apply: the modification is the application time; the plan sealed the rest", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server();
    try {
      const relative = "Allowed/L1.md";
      const { planned, id, start: planStart, end: planEnd } = await replacementPlan(instance, relative, before, requested("After L1."));
      assert.equal(planned.dateRewrite?.datesSetAt, "apply", JSON.stringify(planned.dateRewrite));
      assert.equal(planned.dateRewrite.appliedAt, undefined, "a plan shows a preview");
      const preview = await planRow(idOf(planned));
      within(field(preview.nextContent, "updated_at"), planStart, planEnd, "preview");
      await advance(60_000);
      const { answer, start, end } = await applyReplacement(instance, planned, id);
      assert.equal(answer.outcome, "committed", JSON.stringify(answer));
      const published = await note(relative);
      const updated = within(field(published, "updated_at"), start, end, "published modification");
      assert.ok(updated > planEnd, "after the plan");
      assert.equal(field(published, "created_at"), "2026-01-01T00:00:00", "creation kept");
      assert.equal(published.replace(/^updated_at: .*\n/mu, ""), requested("After L1.").replace(/^updated_at: .*\n/mu, ""),
        "everything but the modification line is the requested content");
      const rewrite = answer.dateRewrite;
      assert.deepEqual({ ...rewrite, appliedAt: undefined }, { requestedSha256: sha(requested("After L1.")), resultSha256: sha(published),
        rewrittenFields: ["updated_at"], unchangedOtherwise: true, datesSetAt: "apply", appliedAt: undefined });
      within(rewrite.appliedAt.slice(0, 19), start, end, "appliedAt");
      assert.equal(answer.planDigest, planned.planDigest, "the plan digest does not move with the dates");
      const seen = (await call(instance, "obsidian_note_replace_status", { planRef: planned.planRef, responseMode: "detailed" })).body;
      assert.equal(seen.outcome, "committed");
      assert.equal(seen.postflight?.status, "verified", JSON.stringify(seen.postflight));
      assert.deepEqual(seen.dateRewrite, rewrite);
      const row = await planRow(idOf(planned));
      assert.equal(row.afterSha256, sha(published), "the plan holds the published bytes");
      assert.equal(row.effectProof?.digest, sha(published));
      assert.equal(row.headlessDates.sealedSha256, sha(preview.nextContent));
      assert.equal(restore(sha(published)), published, "the save journal kept the published bytes");
      assert.equal(seen.afterProof?.details?.sha256, sha(published), JSON.stringify(seen.afterProof));
    } finally { await instance.close(); }
  });

  await check("L2 replacement of a note without a creation field: it is added, the modification is the application time", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server();
    try {
      const relative = "Allowed/L2.md";
      const current = "---\nupdated_at: 2026-01-02T00:00:00\n---\nBefore.\n";
      const { planned, id } = await replacementPlan(instance, relative, current, "---\nupdated_at: 2026-01-02T00:00:00\n---\nAfter L2.\n");
      await advance(60_000);
      const { answer, start, end } = await applyReplacement(instance, planned, id);
      assert.equal(answer.outcome, "committed", JSON.stringify(answer));
      const published = await note(relative);
      within(field(published, "updated_at"), start, end, "modification");
      assert.ok(field(published, "created_at"), "creation added");
      assert.deepEqual(answer.dateRewrite.rewrittenFields.sort(), ["created_at", "updated_at"]);
      assert.equal(answer.dateRewrite.unchangedOtherwise, true);
    } finally { await instance.close(); }
  });

  await check("L3 creation: plan, clock +60 s, apply: creation and modification are the application time", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server();
    try {
      const relative = "Allowed/L3.md", id = key("L3"), content = "---\ntitle: New\n---\nCreated.\n";
      await freshReceipt();
      const planStart = clock();
      const planned = (await call(instance, "obsidian_note_create_plan", { path: relative, idempotencyKey: id, content })).body;
      const planEnd = clock();
      assert.ok(planned.planRef, JSON.stringify(planned));
      assert.equal(planned.dateRewrite?.datesSetAt, "apply", JSON.stringify(planned));
      await advance(60_000);
      await freshReceipt();
      const start = clock();
      const answer = (await call(instance, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey: id })).body;
      const end = clock();
      assert.equal(answer.outcome, "committed", JSON.stringify(answer));
      const published = await note(relative);
      assert.ok(within(field(published, "created_at"), start, end, "creation") > planEnd);
      within(field(published, "updated_at"), start, end, "modification");
      assert.ok(planStart <= planEnd);
      assert.equal(answer.expectedContentSha256, sha(published));
      assert.equal(answer.dateRewrite.resultSha256, sha(published));
      assert.deepEqual(answer.dateRewrite.rewrittenFields.sort(), ["created_at", "updated_at"]);
      assert.equal(answer.dateRewrite.unchangedOtherwise, true);
      assert.equal(answer.planDigest, planned.planDigest);
      const seen = (await call(instance, "obsidian_note_create_status", { planRef: planned.planRef })).body;
      assert.equal(seen.outcome, "committed");
      assert.equal(seen.postflight, "verified");
    } finally { await instance.close(); }
  });

  await check("L4 a difference slipped outside the date lines is refused at the application; inside them it is overwritten", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server();
    try {
      const relative = "Allowed/L4.md";
      const { planned, id } = await replacementPlan(instance, relative, before, requested("After L4."));
      await planRow(idOf(planned), plan => {
        const nextContent = plan.nextContent.replace("title: After", "title: Slipped");
        return { ...plan, nextContent, afterSha256: sha(nextContent) };
      });
      const { answer } = await applyReplacement(instance, planned, id);
      assert.notEqual(answer.outcome, "committed", JSON.stringify(answer));
      assert.equal(answer.refusal?.reasonCode, "headless_markdown_seal_seal", JSON.stringify(answer));
      assert.equal(answer.refusal?.mutationMayHaveApplied, false);
      assert.equal(await note(relative), before, "the note is unchanged");

      const other = await replacementPlan(instance, "Allowed/L4b.md", before, requested("After L4b."));
      await planRow(idOf(other.planned), plan => {
        const nextContent = plan.nextContent.replace(/^updated_at: .*$/mu, "updated_at: 1999-01-01T00:00:00");
        return { ...plan, nextContent, afterSha256: sha(nextContent) };
      });
      const applied = await applyReplacement(instance, other.planned, other.id);
      assert.equal(applied.answer.outcome, "committed", JSON.stringify(applied.answer));
      within(field(await note("Allowed/L4b.md"), "updated_at"), applied.start, applied.end, "the slipped date is replaced");
    } finally { await instance.close(); }
  });

  await check("L5 a stop between the recording and the publication: status reasons on the recorded bytes; after recover, the apply sent again dates at its own time", async () => {
    if (linuxOnly()) return "skipped";
    // a) the worker stops after the save journal kept both versions, before the exchange (admitted, no effect): the
    // note is unchanged and the plan holds the recorded bytes. Status and recover give the plan back to apply; the
    // apply sent again is the attempt that publishes, so the note carries its time, not the stopped attempt's.
    const relative = "Allowed/L5.md";
    let planned, id, recorded;
    const stopping = await server({ OPTIMIKE_TEST_R3_CRASH: "after_replace_prepare" });
    try {
      ({ planned, id } = await replacementPlan(stopping, relative, before, requested("After L5.")));
      await advance(60_000);
      const { answer } = await applyReplacement(stopping, planned, id);
      assert.notEqual(answer.outcome, "committed", JSON.stringify(answer));
    } finally { await stopping.close(); }
    recorded = await planRow(idOf(planned));
    assert.ok(recorded.headlessDates, "the bytes were recorded before the effect");
    assert.equal(sha(recorded.nextContent), recorded.afterSha256);
    assert.equal(await note(relative), before, "no effect");
    assert.equal(restore(recorded.afterSha256), recorded.nextContent, "the save journal kept the recorded bytes");
    await advance(120_000);
    const resumed = await server();
    try {
      const seen = (await call(resumed, "obsidian_note_replace_status", { planRef: planned.planRef })).body;
      assert.equal(seen.dateRewrite?.resultSha256, recorded.afterSha256, JSON.stringify(seen));
      assert.equal(seen.dateRewrite.appliedAt, recorded.headlessDates.stampedAt);
      const recovered = (await call(resumed, "obsidian_note_replace_recover", { planRef: planned.planRef, idempotencyKey: id })).body;
      assert.equal(recovered.phase, "planned", JSON.stringify(recovered));
      // The call that gave the plan back to apply says so: nothing started, the plan is applicable again.
      const back = [seen, recovered].find(body => body.refusal?.reasonCode === "publication_not_started_retry");
      assert.ok(back, JSON.stringify({ seen: seen.refusal, recovered: recovered.refusal }));
      assert.equal(back.refusal.mutationMayHaveApplied, false);
      assert.equal(back.refusal.retryable, true);
      assert.equal(recovered.applyAllowed, true);
      assert.equal(await note(relative), before, "recover wrote nothing");
      const { answer, start, end } = await applyReplacement(resumed, planned, id);
      assert.equal(answer.outcome, "committed", JSON.stringify(answer));
      const published = await note(relative);
      assert.notEqual(published, recorded.nextContent, "not the bytes of the stopped attempt");
      within(field(published, "updated_at"), start, end, "the modification is the time of the attempt that publishes");
      within(answer.dateRewrite.appliedAt.slice(0, 19), start, end, "appliedAt");
      assert.deepEqual({ ...answer.dateRewrite, appliedAt: undefined }, { requestedSha256: sha(requested("After L5.")),
        resultSha256: sha(published), rewrittenFields: ["updated_at"], unchangedOtherwise: true, datesSetAt: "apply", appliedAt: undefined });
      assert.equal(answer.planDigest, planned.planDigest, "the plan digest does not move with the dates");
      const detailed = (await call(resumed, "obsidian_note_replace_status", { planRef: planned.planRef, responseMode: "detailed" })).body;
      assert.equal(detailed.postflight?.status, "verified", JSON.stringify(detailed.postflight));
      assert.deepEqual(detailed.dateRewrite, answer.dateRewrite);
      assert.equal(detailed.afterProof?.details?.sha256, sha(published), JSON.stringify(detailed.afterProof));
      const row = await planRow(idOf(planned));
      assert.equal(row.headlessDates.attempt, 1);
      assert.equal(row.headlessDates.sealedSha256, recorded.headlessDates.sealedSha256);
      assert.equal(restore(sha(published)), published, "the save journal kept the published bytes");
      assert.equal(restore(recorded.afterSha256), recorded.nextContent, "and still keeps the stopped attempt's copy");
      assert.ok(prepared(idOf(planned))?.abandonedAt, "abandoned: that copy was never published");
      assert.equal(prepared(`${idOf(planned)}~1`)?.state, "published");
      // The stopped attempt is closed for good in the worker's journal: no late worker can publish its bytes.
      assert.equal((await workerRow("replace", idOf(planned)))?.phase, "abandoned");
      assert.equal((await workerRow("replace", idOf(planned), 1))?.phase, "committed");
      assert.deepEqual(toVerify(idOf(planned)), [], "the abandoned copy opens no publication to verify");
      // Sent again after the commit (an answer lost): nothing is written again.
      const replay = await applyReplacement(resumed, planned, id);
      assert.equal(replay.answer.outcome, "committed");
      assert.deepEqual(replay.answer.dateRewrite, answer.dateRewrite);
      assert.equal(await note(relative), published, "the same bytes");
    } finally { await resumed.close(); }

    // b) the worker stops right after the exchange: recover settles on the recorded bytes, without a second write.
    const relativeB = "Allowed/L5b.md";
    let plannedB, idB;
    const exchanging = await server({ OPTIMIKE_TEST_R3_CRASH: "after_exchange" });
    try {
      ({ planned: plannedB, id: idB } = await replacementPlan(exchanging, relativeB, before, requested("After L5b.")));
      await advance(60_000);
      const { answer } = await applyReplacement(exchanging, plannedB, idB);
      assert.notEqual(answer.outcome, "committed", JSON.stringify(answer));
    } finally { await exchanging.close(); }
    const recordedB = await planRow(idOf(plannedB));
    assert.equal(sha(await note(relativeB)), recordedB.afterSha256, "the exchange published the recorded bytes");
    const recovering = await server();
    try {
      await freshReceipt();
      const settled = (await call(recovering, "obsidian_note_replace_recover", { planRef: plannedB.planRef, idempotencyKey: idB })).body;
      assert.equal(settled.outcome, "committed", JSON.stringify(settled));
      const seen = (await call(recovering, "obsidian_note_replace_status", { planRef: plannedB.planRef, responseMode: "detailed" })).body;
      assert.equal(seen.postflight?.status, "verified");
      assert.equal(seen.dateRewrite.resultSha256, sha(await note(relativeB)));
      assert.equal(seen.afterProof?.details?.sha256, sha(await note(relativeB)), JSON.stringify(seen.afterProof));
    } finally { await recovering.close(); }
  });
  /** A sealed replacement whose plan journal row is then changed by `change` (a slip outside the server). */
  async function slipped(instance, label, current, next, change) {
    const made = await replacementPlan(instance, `Allowed/${label}.md`, current, next);
    await planRow(idOf(made.planned), plan => {
      const nextContent = change(plan.nextContent);
      assert.notEqual(nextContent, plan.nextContent, `${label}: the slip changes the plan`);
      return { ...plan, nextContent, afterSha256: sha(nextContent) };
    });
    return { ...made, relative: `Allowed/${label}.md` };
  }

  await check("L6 a date the application does not set is still sealed: a changed or removed creation, a modification not due", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server();
    try {
      for (const [label, current, change] of [
        ["L6a", before, text => text.replace("created_at: 2026-01-01T00:00:00", "created_at: 1999-09-09T09:09:09")],
        ["L6b", before, text => text.replace("created_at: 2026-01-01T00:00:00\n", "")],
        // The note was modified a moment ago: within minSecondsBetweenSaves, the application does not date it again.
        ["L6c", before.replace("2026-01-02T00:00:00", stamp(clock())),
          text => text.replace(/^updated_at: .*$/mu, "updated_at: 1999-09-09T09:09:09")],
      ]) {
        const next = current.replace("title: Before", "title: After").replace("Before.", `After ${label}.`);
        const made = await slipped(instance, label, current, next, change);
        const { answer } = await applyReplacement(instance, made.planned, made.id);
        assert.equal(answer.outcome, "conflict", `${label}: ${JSON.stringify(answer)}`);
        assert.equal(answer.refusal?.reasonCode, "headless_markdown_seal_seal", `${label}: ${JSON.stringify(answer)}`);
        assert.equal(answer.refusal?.mutationMayHaveApplied, false);
        assert.equal(await note(made.relative), current, `${label}: the note is unchanged`);
        assert.equal((await planRow(idOf(made.planned))).headlessDates, undefined, `${label}: nothing recorded`);
      }
      // A creation: its plan binds the whole sealed content (request digest), so a slipped date value is refused too.
      const id = key("L6d"), relative = "Allowed/L6d.md";
      await freshReceipt();
      const planned = (await call(instance, "obsidian_note_create_plan", { path: relative, idempotencyKey: id, content: "---\ntitle: New\n---\nL6d.\n" })).body;
      assert.ok(planned.planRef, JSON.stringify(planned));
      await planRow(idOf(planned), plan => {
        const nextContent = plan.nextContent.replace(/^created_at: .*$/mu, "created_at: 1999-09-09T09:09:09");
        assert.notEqual(nextContent, plan.nextContent);
        return { ...plan, nextContent, afterSha256: sha(nextContent) };
      });
      await freshReceipt();
      const answer = (await call(instance, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey: id })).body;
      assert.equal(answer.error?.details?.reasonCode, "create_seal_mismatch", JSON.stringify(answer));
      await assert.rejects(note(relative), { code: "ENOENT" }, "nothing created");
    } finally { await instance.close(); }
  });

  await check("L7 a note changed between plan and application: refused before anything is recorded", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server();
    try {
      const relative = "Allowed/L7.md";
      const { planned, id } = await replacementPlan(instance, relative, before, requested("After L7."));
      const changed = before.replace("Before.", "Changed by a person.");
      await writeFile(path.join(vault, relative), changed);
      const { answer } = await applyReplacement(instance, planned, id);
      assert.equal(answer.outcome, "conflict", JSON.stringify(answer));
      assert.equal(answer.refusal?.reasonCode, "headless_markdown_seal_basis", JSON.stringify(answer));
      assert.equal((await planRow(idOf(planned))).headlessDates, undefined, "no bytes stamped from another base");
      assert.equal(await note(relative), changed);
    } finally { await instance.close(); }
  });

  await check("L8 a seal made before this rule publishes its sealed bytes as they are, and never carries recorded dates", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server();
    try {
      // The same seal as before undatedSha256 existed: its digest binds the whole sealed content.
      const legacy = plan => {
        const { digest, undatedSha256, ...seal } = plan.headlessMarkdown;
        assert.ok(digest && undatedSha256);
        return { ...plan, headlessMarkdown: { ...seal,
          digest: operationDigest({ version: 1, ...seal, binding: plan.bindingFingerprint, result: plan.afterSha256 }) } };
      };
      const old = await replacementPlan(instance, "Allowed/L8.md", before, requested("After L8."));
      const sealed = (await planRow(idOf(old.planned), legacy)).nextContent;
      const published = await applyReplacement(instance, old.planned, old.id);
      assert.equal(published.answer.outcome, "committed", JSON.stringify(published.answer));
      assert.equal(await note("Allowed/L8.md"), sealed, "the sealed bytes, dates of the seal included");
      assert.equal(published.answer.dateRewrite?.datesSetAt, undefined);

      const forged = await replacementPlan(instance, "Allowed/L8b.md", before, requested("After L8b."));
      await planRow(idOf(forged.planned), plan => ({ ...legacy(plan), headlessDates: { sealedSha256: plan.afterSha256,
        stampedAt: new Date().toISOString(), dateRewrite: plan.headlessMarkdown.dateRewrite } }));
      const refused = await applyReplacement(instance, forged.planned, forged.id);
      assert.equal(refused.answer.refusal?.reasonCode, "headless_markdown_seal_seal", JSON.stringify(refused.answer));
      assert.equal(await note("Allowed/L8b.md"), before);
    } finally { await instance.close(); }
  });

  await check("L9 creation refused while Sync runs, applied later: its dates are those of the attempt that publishes", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server();
    try {
      const relative = "Allowed/L9.md", id = key("L9"), content = "---\ntitle: New\n---\nCreated L9.\n";
      await freshReceipt();
      const planned = (await call(instance, "obsidian_note_create_plan", { path: relative, idempotencyKey: id, content })).body;
      assert.ok(planned.planRef, JSON.stringify(planned));
      await advance(10_000);
      await freshReceipt({ state: "running" });
      const refused = (await call(instance, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey: id })).body;
      assert.equal(refused.outcome, null, JSON.stringify(refused));
      assert.equal(refused.refusal?.reasonCode, "headless_markdown_sync_running_retry", JSON.stringify(refused));
      assert.equal(refused.refusal.mutationMayHaveApplied, false);
      await assert.rejects(note(relative), { code: "ENOENT" }, "nothing created");
      const first = await planRow(idOf(planned));
      assert.ok(first.headlessDates, "the refused attempt had dated the plan");
      await advance(240_000);
      await freshReceipt();
      const start = clock();
      const answer = (await call(instance, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey: id })).body;
      const end = clock();
      assert.equal(answer.outcome, "committed", JSON.stringify(answer));
      const published = await note(relative);
      within(field(published, "created_at"), start, end, "creation");
      within(field(published, "updated_at"), start, end, "modification");
      within(answer.dateRewrite.appliedAt.slice(0, 19), start, end, "appliedAt");
      assert.ok(Date.parse(answer.dateRewrite.appliedAt) > Date.parse(first.headlessDates.stampedAt) + 200_000, "not the refused attempt's time");
      assert.equal(answer.expectedContentSha256, sha(published));
      assert.equal(answer.dateRewrite.resultSha256, sha(published));
      assert.deepEqual(answer.dateRewrite.rewrittenFields.sort(), ["created_at", "updated_at"]);
      assert.equal(answer.dateRewrite.unchangedOtherwise, true);
      assert.equal(answer.planDigest, planned.planDigest);
      assert.equal(published.replace(/^(created|updated)_at: .*\n/gmu, ""), content, "nothing else than the date lines");
      const seen = (await call(instance, "obsidian_note_create_status", { planRef: planned.planRef })).body;
      assert.equal(seen.outcome, "committed");
      assert.equal(seen.postflight, "verified");
      assert.deepEqual(seen.dateRewrite, answer.dateRewrite);
      assert.equal(seen.effectProof?.details?.saveJournalSha256, sha(published), JSON.stringify(seen.effectProof));
      assert.equal(restore(sha(published)), published, "the save journal kept the published bytes");
      assert.ok(prepared(idOf(planned))?.abandonedAt, "the refused attempt's copy is abandoned, never published");
      // The refused attempt is fenced as never started in the worker's journal: no late worker can publish its bytes.
      assert.deepEqual({ ...await workerRow("create", idOf(planned)) }, { state: "settled", verdict: "not_published" });
      assert.equal((await workerRow("create", idOf(planned), 1))?.verdict, "committed");
      assert.deepEqual(toVerify(idOf(planned)), [], "the abandoned copy opens no publication to verify");
      // Sent again after the commit: nothing is written again.
      const replay = (await call(instance, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey: id })).body;
      assert.equal(replay.outcome, "committed");
      assert.equal(await note(relative), published);
    } finally { await instance.close(); }
  });

  await check("L10 replacement refused while Sync runs, applied later: the modification is judged and dated by the attempt that publishes", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server();
    try {
      // The note was saved a moment ago: within minSecondsBetweenSaves, the first attempt does not date it.
      const relative = "Allowed/L10.md";
      const current = before.replace("2026-01-02T00:00:00", stamp(clock()));
      const next = current.replace("title: Before", "title: After").replace("Before.", "After L10.");
      const { planned, id } = await replacementPlan(instance, relative, current, next);
      const refused = await applyReplacement(instance, planned, id, { state: "running" });
      assert.equal(refused.answer.outcome, null, JSON.stringify(refused.answer));
      assert.equal(refused.answer.refusal?.reasonCode, "headless_markdown_sync_running_retry", JSON.stringify(refused.answer));
      assert.deepEqual(refused.answer.dateRewrite.rewrittenFields, [], "the refused attempt did not date the note");
      assert.equal(await note(relative), current, "no effect");
      await advance(60_000);
      const { answer, start, end } = await applyReplacement(instance, planned, id);
      assert.equal(answer.outcome, "committed", JSON.stringify(answer));
      const published = await note(relative);
      within(field(published, "updated_at"), start, end, "the modification is the time of the attempt that publishes");
      assert.equal(field(published, "created_at"), "2026-01-01T00:00:00", "creation kept");
      assert.deepEqual(answer.dateRewrite.rewrittenFields, ["updated_at"]);
      assert.equal(answer.dateRewrite.resultSha256, sha(published));
      assert.equal(answer.dateRewrite.unchangedOtherwise, true);
      within(answer.dateRewrite.appliedAt.slice(0, 19), start, end, "appliedAt");
      const seen = (await call(instance, "obsidian_note_replace_status", { planRef: planned.planRef, responseMode: "detailed" })).body;
      assert.equal(seen.postflight?.status, "verified", JSON.stringify(seen.postflight));
      assert.deepEqual(seen.dateRewrite, answer.dateRewrite);
      assert.equal(restore(sha(published)), published);
      assert.equal(restore(sha(current)), current, "the replaced version is kept");
      assert.equal((await workerRow("replace", idOf(planned)))?.phase, "abandoned", "the refused attempt is closed");
    } finally { await instance.close(); }
  });

  // ---- A: concurrent applies of one plan (Linux), in a child process: scripts/headless-apply-race.mjs ----
  // A resend while the first apply is in flight, in the same server or in a second one on the same state. Whatever
  // the interleaving, the plan settles committed with the bytes on disk, every answer is honest (committed with the
  // disk's SHA-256, or nothing started), and the save journal keeps no publication to verify.
  const race = async scenario => {
    const directory = await mkdtemp(path.join(scratch, `race-${scenario}-`));
    const { stdout } = await execFileAsync(process.execPath, [path.join(here, "headless-apply-race.mjs"), scenario, directory],
      { cwd: path.dirname(here), timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
    const line = stdout.split("\n").find(entry => entry.startsWith("RESULT "));
    assert.ok(line, stdout.slice(-2000));
    const result = JSON.parse(line.slice("RESULT ".length));
    assert.ok(!result.timedOut, `${scenario} did not settle`);
    return result;
  };
  const settledOnce = (result, label) => {
    const seen = JSON.stringify(result);
    assert.equal(result.status, "committed", `${label}: ${seen}`);
    assert.equal(result.diskSha256, result.planSha256, `${label}: the note holds the plan's bytes ${seen}`);
    assert.deepEqual(result.toVerify, [], `${label}: no publication left to verify ${seen}`);
    for (const [who, answer] of Object.entries(result.answers)) {
      if (answer.outcome === "committed") assert.equal(answer.resultSha256, result.diskSha256, `${label}: ${who} receipt ${seen}`);
      else assert.deepEqual([answer.reasonCode, answer.mutationMayHaveApplied], ["headless_apply_in_progress_retry", false], `${label}: ${who} ${seen}`);
    }
  };
  const scenarios = [
    ["A1", "replace-same", "replacement resent in the same server while the first apply is dated, not admitted: it waits, then answers the commit"],
    ["A2", "replace-live", "replacement resent to a second server while the first is dated, not admitted: nothing started, the first publishes"],
    ["A3", "replace-lapsed", "replacement resent to a second server once the first one's lease lapsed: the first can no longer be admitted, the resend publishes its own attempt"],
    ["A4", "replace-stale", "replacement resent from a read older than the admission of the first: it never retires a live attempt"],
    ["A5", "create-same", "creation resent in the same server while the first apply is dated, not admitted: it waits, then answers the commit"],
    ["A6", "create-live", "creation resent to a second server while the first is dated, not admitted: nothing started, the first publishes"],
    ["A7", "create-lapsed", "creation resent to a second server once the first one's lease lapsed: the first can no longer be admitted, the resend publishes its own attempt"],
    ["A8", "create-stale", "creation resent from a read older than the admission of the first: it never retires a live attempt"],
  ];
  for (const [name, scenario, title] of scenarios) {
    await check(`${name} ${title}`, async () => {
      if (linuxOnly()) return "skipped";
      const result = await race(scenario);
      settledOnce(result, scenario);
      if (scenario.endsWith("-lapsed")) {
        assert.equal(result.attempt, 1, "the attempt that publishes is the resend's");
        assert.equal(result.answers.first.reasonCode, "headless_apply_in_progress_retry", "the stalled first apply started nothing");
      }
      if (scenario.endsWith("-live")) assert.equal(result.attempt, 0, "the live attempt is never retired");
    });
  }
  await check("A9 thirty resends 0 to 60 ms after the first, same server and second server, without breakpoints", async () => {
    if (linuxOnly()) return "skipped";
    for (const scenario of ["natural-same", "natural-live"]) {
      const { counts } = await race(scenario);
      assert.deepEqual(counts, { "committed|disk=plan": 30 }, scenario);
    }
  });
} finally {
  const failed = outcomes.filter(outcome => !outcome.ok).length;
  const skipped = outcomes.filter(outcome => outcome.skipped).length;
  console.log(`dates at application: ${outcomes.length - failed - skipped} passed, ${skipped} skipped, ${failed} failed`);
}
