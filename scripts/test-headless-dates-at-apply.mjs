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
const { createFilesystemWriteAuthority, defaultFilesystemAuthorityStateDirectory } = await import("../dist/services/operations/headlessWriteAuthority.js");
const { ObsidianNoteReplaceJournal, ObsidianNoteReplaceConcurrencyError } = await import("../dist/services/operations/obsidianNoteReplaceJournal.js");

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
const clockModule = path.join(here, "headless-test-clock.mjs");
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
/** The write worker's row of a plan (read only): a replacement's phase, a creation's state and verdict. */
async function workerRow(kind, operationId) {
  const { DatabaseSync } = await import("node:sqlite");
  const authority = createFilesystemWriteAuthority(vault, defaultFilesystemAuthorityStateDirectory());
  const id = operationDigest({ [kind === "create" ? "headlessNoteCreate" : "headlessNoteReplace"]: operationId,
    binding: authority.binding });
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
/** The publications the save journal asks a person to verify, for one plan. */
const toVerify = operationId => {
  const journal = openJournal({ root: saveJournal, vault, syncRoots: [] });
  try { return journal.publicationsToVerify().filter(item => item.planId === operationId); } finally { journal.close(); }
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
    const { content, set } = dates.applyFilesystemDates(policy, "Allowed/U1.md", sealed, now, { content: before });
    assert.equal(field(content, "updated_at"), "2026-03-01T10:00:07");
    assert.equal(field(content, "created_at"), "2026-01-01T00:00:00");
    assert.deepEqual(set, ["updated_at"]);
    assert.equal(dates.describeDateRewrite(policy, sealed, content).unchangedOtherwise, true);
    assert.equal(dates.undatedSha256(policy, content), dates.undatedSha256(policy, sealed));
    assert.notEqual(dates.undatedSha256(policy, content.replace("Body.", "Other.")), dates.undatedSha256(policy, sealed), "the body is sealed");
    assert.notEqual(dates.undatedSha256(policy, content.replace("title: After", "title: Other")), dates.undatedSha256(policy, sealed),
      "another property is sealed");
  });
  await check("U2 application: a missing or empty creation field of an existing note stays as it is, the modification takes the application time", () => {
    for (const line of ["", "created_at:\n", 'created_at: ""\n']) {
      const current = `---\n${line}updated_at: 2026-01-02T00:00:00\n---\nBefore.\n`;
      const sealed = current.replace("Before.", "After.");
      const { content, set } = dates.applyFilesystemDates(policy, "Allowed/U2.md", sealed, Date.parse("2026-03-01T10:00:09Z"), { content: current });
      assert.equal(content, sealed.replace("2026-01-02T00:00:00", "2026-03-01T10:00:09"), JSON.stringify(line));
      assert.deepEqual(set, ["updated_at"]);
    }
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
      { content: current }).set, [], "within minSecondsBetweenSaves");
    assert.deepEqual(dates.applyFilesystemDates(policy, "Allowed/U4.md", sealed, Date.parse("2026-03-01T10:00:06Z"),
      { content: current }).set, ["updated_at"], "the interval elapsed between plan and application");
    assert.deepEqual(dates.applyFilesystemDates(policy, "Allowed/U4.md", current, Date.parse("2026-03-01T11:00:00Z"),
      { content: current }).set, [], "same body: not a modification in body mode");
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
  await check("U7 the worker dates the sealed bytes under the lock: only the date lines change, or it refuses", () => {
    const req = requested("Body.");
    const live = { ...policy, digest: "live" };
    const sealed = req.replace("2026-01-02T00:00:00", "2026-03-01T10:00:00");
    const seal = { policyDigest: "live", undatedSha256: dates.undatedSha256(live, sealed), rewrite: dates.describeDateRewrite(live, req, sealed),
      maxBytes: 4096 };
    const now = Date.parse("2026-03-01T10:00:07Z");
    const stamped = dates.stampSealedDates(live, seal, "Allowed/U7.md", sealed, { content: before }, now);
    assert.equal(field(stamped.content, "updated_at"), "2026-03-01T10:00:07");
    assert.equal(field(stamped.content, "created_at"), "2026-01-01T00:00:00");
    assert.equal(stamped.sha256, sha(stamped.content));
    assert.equal(stamped.stampedAt, new Date(now).toISOString());
    assert.deepEqual(stamped.dateRewrite, { requestedSha256: sha(req), resultSha256: sha(stamped.content), rewrittenFields: ["updated_at"], unchangedOtherwise: true });
    const refusal = (content, sealOverride = {}, policyOverride = live) =>
      dates.stampSealedDates(policyOverride, { ...seal, ...sealOverride }, "Allowed/U7.md", content, { content: before }, now).refusal;
    assert.equal(refusal(sealed.replace("Body.", "Other.")), "seal", "a byte outside the date lines");
    assert.equal(refusal(sealed, {}, { ...live, digest: "other" }), "policy", "another date policy");
    assert.equal(refusal(sealed, { maxBytes: 10 }), "size");
    assert.equal(refusal(sealed, { rewrite: { ...seal.rewrite, rewrittenFields: ["created_at", "updated_at"] } }), "dates",
      "a field the seal dated and the policy does not date now");
    const quoted = text => text.replace("updated_at:", '"updated_at":');
    assert.equal(dates.stampSealedDates(live, { ...seal, undatedSha256: dates.undatedSha256(live, quoted(sealed)), rewrite: undefined },
      "Allowed/U7.md", quoted(sealed), { content: quoted(before) }, now).refusal, "seal", "a date under a quoted name, which the plan now refuses");
  });

  await check("U8 every plan transition, the commit included, is refused when the plan changed since the revision it was decided on", () => {
    const journal = new ObsidianNoteReplaceJournal(path.join(scratch, "u8-plans.sqlite"));
    try {
      const plan = journal.create({ idempotencyKey: "u8", requestDigest: sha("u8"), path: "Allowed/U8.md", beforeSha256: sha("Before.\n"),
        afterSha256: sha("After.\n"), nextContent: "After.\n", bindingFingerprint: sha("vault") });
      const applying = journal.transition(plan.operationId, ["planned"], "applying", undefined, undefined, undefined, undefined, plan);
      const unknown = journal.transition(plan.operationId, ["applying"], "outcome_unknown", "publication_unverified",
        applying.executionOwner?.attemptId, undefined, undefined, applying);
      assert.throws(() => journal.transition(plan.operationId, ["outcome_unknown"], "planned", undefined, undefined, undefined, undefined, applying),
        ObsidianNoteReplaceConcurrencyError, "a move decided on an older revision");
      const proof = { kind: "test", digest: sha("After.\n") };
      assert.throws(() => journal.commitAfterVerifiedProof(plan.operationId, ["applying", "outcome_unknown"], proof, applying),
        ObsidianNoteReplaceConcurrencyError, "a commit decided on an older revision");
      assert.equal(journal.get(plan.operationId).status, "outcome_unknown");
      const settled = { nextContent: "After!\n", afterSha256: sha("After!\n"),
        headlessDates: { sealedSha256: sha("After.\n"), stampedAt: new Date().toISOString(),
          dateRewrite: { requestedSha256: sha("After.\n"), resultSha256: sha("After!\n"), rewrittenFields: [], unchangedOtherwise: false } } };
      const committed = journal.commitAfterVerifiedProof(plan.operationId, ["applying", "outcome_unknown"],
        { kind: "test", digest: sha("After!\n") }, unknown, settled);
      assert.equal(committed.status, "committed");
      assert.equal(committed.afterSha256, sha("After!\n"), "the receipt comes from the effect");
    } finally { journal.close(); }
  });

  // ---- L: the real server (Linux) ----
  // Loaded by the server and its worker (NODE_OPTIONS): Date.now is the real time plus the offset of clock.json.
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

  // The server never writes a creation date it does not know: the birth time of a file on a Sync copy is its download.
  // Every note below was just written, so its file birth time is now.
  const FAMILIES = "note-replace,note-create,text-patch,frontmatter-patch";
  const allFamilies = { OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: FAMILIES, OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: FAMILIES };
  const bodyPatch = { operations: [{ op: "replace_literal", search: "Before.", replacement: "After." }] };
  const keyPatch = [{ op: "set", key: "label", value: "changed" }];
  const editBody = text => text.replace("Before.", "After.");
  const editKey = text => text.replace("label: old", 'label: "changed"');
  const CHANGES = {
    replace: { tool: "obsidian_note_replace", input: text => ({ nextContent: editBody(text), expectedBeforeSha256: sha(text) }), edit: editBody, dated: true },
    text: { tool: "obsidian_text_patch", input: () => bodyPatch, edit: editBody, dated: true },
    // In body hash mode, a change of the properties alone is not a modification.
    frontmatter: { tool: "obsidian_frontmatter_patch", input: () => ({ operations: keyPatch }), edit: editKey, dated: false },
    composed: { tool: "obsidian_text_patch", input: () => ({ ...bodyPatch, frontmatterOperations: keyPatch }), edit: text => editKey(editBody(text)), dated: true },
  };
  async function changePlan(instance, shape, relative, current) {
    const { tool, input } = CHANGES[shape], id = key(path.basename(relative, ".md"));
    await writeFile(path.join(vault, relative), current);
    await freshReceipt();
    const planned = (await call(instance, tool + "_plan", { path: relative, idempotencyKey: id, ...input(current) })).body;
    assert.ok(planned.planRef, JSON.stringify(planned));
    const act = async (role, target = instance) => {
      await freshReceipt();
      const start = clock();
      const answer = (await call(target, `${tool}_${role}`, { planRef: planned.planRef, ...(role === "status" ? {} : { idempotencyKey: id }) })).body;
      return { answer, start, end: clock() };
    };
    return { planned, id, act };
  }
  /** The published note is the requested change, its modification line apart when it is due; it has no new creation. */
  function onlyModificationDated({ answer, start, end }, published, expected, dated, label) {
    assert.equal(answer.outcome, "committed", `${label}: ${JSON.stringify(answer)}`);
    if (dated) within(field(published, "updated_at"), start, end, label + ": modification");
    assert.equal(dated ? published.replace(/^updated_at: .*$/mu, "updated_at: -") : published,
      dated ? expected.replace(/^updated_at: .*$/mu, "updated_at: -") : expected, label);
    assert.deepEqual(answer.dateRewrite.rewrittenFields, dated ? ["updated_at"] : [], label + ": the receipt names the fields written");
    assert.equal(answer.dateRewrite.resultSha256, sha(published), label);
  }
  await check("L2 a change of an existing note without a creation date never adds one, whatever the tool", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server(allFamilies);
    try {
      for (const [shape, { edit, dated }] of Object.entries(CHANGES)) {
        for (const [label, line] of [["absent", ""], ["empty", "created_at:\n"]]) {
          const relative = `Allowed/L2-${shape}-${label}.md`;
          const current = `---\n${line}updated_at: 2026-01-02T00:00:00\nlabel: old\n---\nBefore.\n`;
          const { planned, act } = await changePlan(instance, shape, relative, current);
          assert.deepEqual(planned.dateRewrite.rewrittenFields, dated ? ["updated_at"] : [], `${relative}: the plan does not announce a creation date`);
          await advance(60_000);
          onlyModificationDated(await act("apply"), await note(relative), edit(current), dated, relative);
        }
        if (shape !== "replace" && shape !== "text") continue;
        const relative = `Allowed/L2-${shape}-bare.md`;
        const { act } = await changePlan(instance, shape, relative, "Before.\n");
        onlyModificationDated(await act("apply"), await note(relative), "---\nupdated_at: -\n---\nAfter.\n", true, relative);
      }
    } finally { await instance.close(); }
  });

  await check("L2b a note without a creation date saved a moment ago: no date within the interval, the modification alone once it elapsed", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server(allFamilies);
    try {
      for (const [shape, { edit, dated }] of Object.entries(CHANGES)) for (const later of [0, 60_000]) {
        const relative = `Allowed/L2b-${shape}-${later}.md`;
        // Dated ahead of the clock, so that the plan is always within the interval, and out of it a minute later.
        const current = `---\nupdated_at: ${stamp(clock() + 20_000)}\nlabel: old\n---\nBefore.\n`;
        const { planned, act } = await changePlan(instance, shape, relative, current);
        assert.deepEqual(planned.dateRewrite.rewrittenFields, [], relative);
        await advance(later);
        onlyModificationDated(await act("apply"), await note(relative), edit(current), dated && later > 0, relative);
      }
    } finally { await instance.close(); }
  });

  await check("L2c a stopped change of a note without a creation date, then recover: none is added", async () => {
    if (linuxOnly()) return "skipped";
    for (const [point, published] of [["before_replace_dates", false], ["after_exchange", true]]) {
      const plans = [];
      for (const shape of ["replace", "text", "frontmatter"]) {
        const relative = `Allowed/L2c-${shape}-${point}.md`;
        const current = "---\nupdated_at: 2026-01-02T00:00:00\nlabel: old\n---\nBefore.\n";
        const stopping = await server({ ...allFamilies, OPTIMIKE_TEST_R3_CRASH: point });
        try {
          const plan = await changePlan(stopping, shape, relative, current);
          const attempt = await plan.act("apply");
          assert.notEqual(attempt.answer.outcome, "committed", JSON.stringify(attempt.answer));
          plans.push({ ...plan, shape, relative, current, attempt });
        } finally { await stopping.close(); }
        const resumed = await server(allFamilies);
        try {
          const { act, attempt } = plans.at(-1);
          let settled = await act("recover", resumed);
          if (!published) {
            assert.equal(settled.answer.refusal?.reasonCode, "publication_not_started_retry", JSON.stringify(settled.answer));
            settled = await act("apply", resumed);
          }
          onlyModificationDated({ ...settled, ...(published ? { start: attempt.start } : {}) }, await note(relative),
            CHANGES[shape].edit(current), CHANGES[shape].dated, relative);
        } finally { await resumed.close(); }
      }
    }
  });

  await check("L2d a plan sealed by 4.1.0 or earlier that adds the file's birth time as creation date is refused without effect, and the same change planned again applies", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server(allFamilies);
    try {
      for (const legacy of [false, true]) {
        const relative = `Allowed/L2d-${legacy}.md`;
        const current = "---\nupdated_at: 2026-01-02T00:00:00\n---\nBefore.\n";
        const { planned, act } = await changePlan(instance, "replace", relative, current);
        // The seal those versions made: the creation line after the modification one, named in the rewrite. The first
        // versions sealed the dates themselves (no undatedSha256) and published them as they were.
        await planRow(idOf(planned), plan => {
          const nextContent = plan.nextContent.replace(/^(updated_at: (.*)\n)/mu, "$1created_at: $2\n"), afterSha256 = sha(nextContent);
          const { digest, undatedSha256, ...rest } = plan.headlessMarkdown;
          assert.ok(digest && undatedSha256 && nextContent !== plan.nextContent);
          const seal = { ...rest, dateRewrite: { ...rest.dateRewrite, resultSha256: afterSha256, rewrittenFields: ["updated_at", "created_at"] },
            ...(legacy ? {} : { undatedSha256 }) };
          return { ...plan, nextContent, afterSha256, headlessMarkdown: { ...seal,
            digest: operationDigest({ version: 1, ...seal, binding: plan.bindingFingerprint, result: legacy ? afterSha256 : undatedSha256 }) } };
        });
        const { answer } = await act("apply");
        assert.deepEqual([answer.outcome, answer.refusal?.reasonCode, answer.refusal?.mutationMayHaveApplied],
          ["conflict", "headless_markdown_seal_dates", false], JSON.stringify(answer));
        assert.match(answer.refusal.message, /new idempotencyKey/u);
        assert.equal(await note(relative), current, "the note is unchanged");
        const again = await changePlan(instance, "replace", relative, current);
        onlyModificationDated(await again.act("apply"), await note(relative), editBody(current), true, relative);
      }
    } finally { await instance.close(); }
  });

  await check("L2e the status of such a plan says that it cannot be applied, before any apply; an ordinary plan stays applicable", async () => {
    const instance = await server(allFamilies);
    try {
      const relative = "Allowed/L2e.md", current = "---\nupdated_at: 2026-01-02T00:00:00\n---\nBefore.\n";
      const { planned, act } = await changePlan(instance, "replace", relative, current);
      const seen = async () => { const { answer } = await act("status"); return [answer.phase, answer.applyAllowed, answer.refusal?.reasonCode, answer.refusal?.mutationMayHaveApplied]; };
      assert.deepEqual(await seen(), ["planned", true, undefined, undefined]);
      await planRow(idOf(planned), plan => {
        const nextContent = plan.nextContent.replace(/^(updated_at: (.*)\n)/mu, "$1created_at: $2\n"), afterSha256 = sha(nextContent);
        const { digest, ...rest } = plan.headlessMarkdown;
        assert.ok(digest && rest.undatedSha256);
        const seal = { ...rest, dateRewrite: { ...rest.dateRewrite, resultSha256: afterSha256, rewrittenFields: ["updated_at", "created_at"] } };
        return { ...plan, nextContent, afterSha256, headlessMarkdown: { ...seal,
          digest: operationDigest({ version: 1, ...seal, binding: plan.bindingFingerprint, result: rest.undatedSha256 }) } };
      });
      assert.deepEqual(await seen(), ["planned", false, "headless_markdown_seal_dates", false]);
      const { answer } = await act("apply");
      assert.deepEqual([answer.outcome, answer.refusal?.reasonCode], ["conflict", "headless_markdown_seal_dates"], JSON.stringify(answer));
      assert.equal(await note(relative), current, "the note is unchanged");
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
      assert.equal(seen.postflight?.status, "verified");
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

  await check("L5 a stop before the effect: undated, recover proves it under the lock and the apply sent again dates at its own time; dated, the plan is refused and its dates are never published", async () => {
    if (linuxOnly()) return "skipped";
    // a) the worker stops under the lock before dating (no effect, nothing dated): the plan stays unknown until recover
    // decides under the lock, then the apply sent again dates and publishes at its own time.
    const relative = "Allowed/L5.md";
    let planned, id;
    const stopping = await server({ OPTIMIKE_TEST_R3_CRASH: "before_replace_dates" });
    try {
      ({ planned, id } = await replacementPlan(stopping, relative, before, requested("After L5.")));
      await advance(60_000);
      const { answer } = await applyReplacement(stopping, planned, id);
      assert.equal(answer.outcome, "outcome_unknown", JSON.stringify(answer));
    } finally { await stopping.close(); }
    const sealed = await planRow(idOf(planned));
    assert.equal(sealed.headlessDates, undefined, "the plan stays as sealed");
    assert.equal(await note(relative), before, "no effect");
    assert.equal(prepared(idOf(planned)), null, "nothing kept for an undated attempt");
    await advance(120_000);
    const resumed = await server();
    try {
      const seen = (await call(resumed, "obsidian_note_replace_status", { planRef: planned.planRef })).body;
      assert.equal(seen.outcome, "outcome_unknown", "status never gives the plan back without the lock");
      assert.equal(seen.refusal?.mutationMayHaveApplied, true, JSON.stringify(seen));
      await freshReceipt();
      const recovered = (await call(resumed, "obsidian_note_replace_recover", { planRef: planned.planRef, idempotencyKey: id })).body;
      assert.equal(recovered.phase, "planned", JSON.stringify(recovered));
      assert.equal(recovered.refusal?.reasonCode, "publication_not_started_retry", JSON.stringify(recovered));
      assert.equal(recovered.refusal.mutationMayHaveApplied, false);
      assert.equal(recovered.refusal.retryable, true);
      assert.equal(recovered.applyAllowed, true);
      assert.equal(await note(relative), before, "recover wrote nothing");
      const { answer, start, end } = await applyReplacement(resumed, planned, id);
      assert.equal(answer.outcome, "committed", JSON.stringify(answer));
      const published = await note(relative);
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
      assert.equal(row.afterSha256, sha(published), "the receipt comes from the effect");
      assert.equal(row.headlessDates.sealedSha256, sealed.afterSha256);
      assert.equal(restore(sha(published)), published, "the save journal kept the published bytes");
      assert.equal(prepared(idOf(planned))?.state, "published");
      assert.deepEqual(toVerify(idOf(planned)), []);
      const replay = await applyReplacement(resumed, planned, id);
      assert.equal(replay.answer.outcome, "committed");
      assert.deepEqual(replay.answer.dateRewrite, answer.dateRewrite);
      assert.equal(await note(relative), published, "the same bytes");
    } finally { await resumed.close(); }

    // b) the worker stops after dating, once the save journal kept both versions, before the exchange: a plan is dated
    // once, so recover refuses it under the lock (nothing written, the dated copy abandoned, never published).
    const relativeB = "Allowed/L5b.md";
    let plannedB, idB;
    const dating = await server({ OPTIMIKE_TEST_R3_CRASH: "after_replace_prepare" });
    try {
      ({ planned: plannedB, id: idB } = await replacementPlan(dating, relativeB, before, requested("After L5b.")));
      const { answer } = await applyReplacement(dating, plannedB, idB);
      assert.equal(answer.outcome, "outcome_unknown", JSON.stringify(answer));
    } finally { await dating.close(); }
    assert.equal((await planRow(idOf(plannedB))).headlessDates, undefined, "the plan stays as sealed");
    const kept = prepared(idOf(plannedB));
    assert.equal(kept?.state, "prepared", "the dated copy was kept");
    const refusing = await server();
    try {
      await freshReceipt();
      const recovered = (await call(refusing, "obsidian_note_replace_recover", { planRef: plannedB.planRef, idempotencyKey: idB })).body;
      assert.equal(recovered.outcome, "rejected", JSON.stringify(recovered));
      assert.equal(recovered.refusal?.reasonCode, "dated_attempt_stopped");
      assert.equal(recovered.refusal.mutationMayHaveApplied, false);
      assert.equal(await note(relativeB), before, "nothing written");
      assert.ok(prepared(idOf(plannedB))?.abandonedAt, "the dated copy is abandoned");
      assert.equal(restore(kept.sha256)?.length > 0, true, "and stays restorable");
      assert.deepEqual(toVerify(idOf(plannedB)), [], "no publication to verify");
      assert.equal((await workerRow("replace", idOf(plannedB)))?.phase, "abandoned");
      const again = await applyReplacement(refusing, plannedB, idB);
      assert.equal(again.answer.outcome, "rejected", "never published later with the stopped attempt's dates");
      assert.equal(await note(relativeB), before);
    } finally { await refusing.close(); }

    // c) the worker stops right after the exchange: recover settles on the bytes it published, without a second write.
    const relativeC = "Allowed/L5c.md";
    let plannedC, idC;
    const exchanging = await server({ OPTIMIKE_TEST_R3_CRASH: "after_exchange" });
    try {
      ({ planned: plannedC, id: idC } = await replacementPlan(exchanging, relativeC, before, requested("After L5c.")));
      const { answer } = await applyReplacement(exchanging, plannedC, idC);
      assert.notEqual(answer.outcome, "committed", JSON.stringify(answer));
    } finally { await exchanging.close(); }
    const recovering = await server();
    try {
      await freshReceipt();
      const settled = (await call(recovering, "obsidian_note_replace_recover", { planRef: plannedC.planRef, idempotencyKey: idC })).body;
      assert.equal(settled.outcome, "committed", JSON.stringify(settled));
      const published = await note(relativeC);
      const seen = (await call(recovering, "obsidian_note_replace_status", { planRef: plannedC.planRef, responseMode: "detailed" })).body;
      assert.equal(seen.postflight?.status, "verified");
      assert.equal(seen.dateRewrite.resultSha256, sha(published));
      assert.equal(seen.afterProof?.details?.sha256, sha(published), JSON.stringify(seen.afterProof));
      assert.equal((await planRow(idOf(plannedC))).afterSha256, sha(published));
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
      assert.equal(first.headlessDates, undefined, "the refused attempt dated nothing: Sync is checked first");
      const refusedAt = clock();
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
      assert.ok(Date.parse(answer.dateRewrite.appliedAt) > refusedAt + 200_000, "not the refused attempt's time");
      assert.equal(answer.expectedContentSha256, sha(published));
      assert.equal(answer.dateRewrite.resultSha256, sha(published));
      assert.deepEqual(answer.dateRewrite.rewrittenFields.sort(), ["created_at", "updated_at"]);
      assert.equal(answer.dateRewrite.unchangedOtherwise, true);
      assert.equal(answer.planDigest, planned.planDigest);
      assert.equal(published.replace(/^(created|updated)_at: .*\n/gmu, ""), content, "nothing else than the date lines");
      const seen = (await call(instance, "obsidian_note_create_status", { planRef: planned.planRef })).body;
      assert.equal(seen.outcome, "committed");
      assert.equal(seen.postflight?.status, "verified");
      assert.deepEqual(seen.dateRewrite, answer.dateRewrite);
      assert.equal(seen.effectProof?.details?.saveJournalSha256, sha(published), JSON.stringify(seen.effectProof));
      assert.equal(restore(sha(published)), published, "the save journal kept the published bytes");
      assert.equal(prepared(idOf(planned))?.state, "published", "one copy, the published one");
      assert.deepEqual({ ...await workerRow("create", idOf(planned)) }, { state: "settled", verdict: "committed" });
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
      assert.equal((await workerRow("replace", idOf(planned)))?.phase, "committed", "one row, the attempt that publishes");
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
    assert.equal(result.broken, undefined, `${scenario}: ${result.broken}`);
    return result;
  };
  // The order each scenario names happened (awaited, never timed): the resend decided on the plan still planned, and
  // that decision moved nothing; in the stale scenarios, after the first apply was admitted.
  const ordered = (result, label) => {
    const seen = JSON.stringify(result.order);
    assert.equal(result.order?.resendRead, "planned", `${label}: the resend read the plan before the first was admitted ${seen}`);
    if (label.endsWith("-stale")) assert.equal(result.order.admittedStatus, "applying", `${label}: the first was admitted ${seen}`);
    assert.equal(result.order.resendMovedNothing, true, `${label}: the resend's decision on its older read moved the plan ${seen}`);
  };
  const settledOnce = (result, label) => {
    const seen = JSON.stringify(result);
    assert.equal(result.status, "committed", `${label}: ${seen}`);
    assert.equal(result.diskSha256, result.planSha256, `${label}: the note holds the plan's bytes ${seen}`);
    assert.deepEqual(result.toVerify, [], `${label}: no publication left to verify ${seen}`);
    for (const [who, answer] of Object.entries(result.answers)) {
      // Honest answers only: a commit with the disk's SHA-256, or an answer that does not say "nothing written".
      if (answer.outcome === "committed") assert.equal(answer.resultSha256, result.diskSha256, `${label}: ${who} receipt ${seen}`);
      else assert.notEqual(answer.mutationMayHaveApplied, false, `${label}: ${who} says nothing written ${seen}`);
    }
  };
  const scenarios = [
    ["A1", "replace-same", "replacement resent in the same server while the first apply is not admitted: one publication, the commit answered"],
    ["A2", "replace-live", "replacement resent to a second server while the first is not admitted: one publication, honest answers"],
    ["A3", "replace-lapsed", "replacement resent to a second server once the first one's lease lapsed: one publication, honest answers"],
    ["A4", "replace-stale", "replacement resent from a read older than the admission of the first: its decision on that read is refused and moves nothing"],
    ["A5", "create-same", "creation resent in the same server while the first apply is not admitted: one publication, the commit answered"],
    ["A6", "create-live", "creation resent to a second server while the first is not admitted: one publication, honest answers"],
    ["A7", "create-lapsed", "creation resent to a second server once the first one's lease lapsed: one publication, honest answers"],
    ["A8", "create-stale", "creation resent from a read older than the admission of the first: its decision on that read is refused and moves nothing"],
    ...["text", "frontmatter"].flatMap((family, index) => [
      ["same", "resent in the same server while the first apply is not admitted: one publication, the commit answered"],
      ["live", "resent to a second server while the first is not admitted: one publication, honest answers"],
      ["lapsed", "resent to a second server once the first one's lease lapsed: one publication, honest answers"],
      ["stale", "resent from a read older than the admission of the first: its decision on that read is refused and moves nothing"],
    ].map(([order, title], rank) => [`A${10 + index * 4 + rank}`, `${family}-${order}`, `${family} patch ${title}`])),
  ];
  for (const [name, scenario, title] of scenarios) {
    await check(`${name} ${title}`, async () => {
      if (linuxOnly()) return "skipped";
      const result = await race(scenario);
      ordered(result, scenario);
      settledOnce(result, scenario);
    });
  }
  await check("A9 thirty resends 0 to 60 ms after the first, same server and second server, without breakpoints", async () => {
    if (linuxOnly()) return "skipped";
    for (const scenario of ["natural-same", "natural-live"]) {
      const { counts } = await race(scenario);
      assert.deepEqual(counts, { "committed|disk=plan": 30 }, scenario);
    }
  });
  // ---- F: the frontier, witnesses of the counter-review (scripts/headless-dates-frontier.mjs) ----
  // Each witness reports the steps of the order it names, as observed (awaited events, a controlled clock): every step
  // listed here must be there and true, so a witness that passed without its interleaving fails.
  const frontier = async (scenario, env = {}, steps = []) => {
    const directory = await mkdtemp(path.join(scratch, `frontier-${scenario}-`));
    const { stdout } = await execFileAsync(process.execPath, [path.join(here, "headless-dates-frontier.mjs"), scenario, directory],
      { cwd: path.dirname(here), timeout: 300_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, ...env } });
    const line = stdout.split("\n").find(entry => entry.startsWith("RESULT "));
    assert.ok(line, stdout.slice(-2000));
    const result = JSON.parse(line.slice("RESULT ".length));
    assert.ok(result.ok, `${scenario}: ${JSON.stringify(result).slice(0, 4000)}`);
    assert.deepEqual(Object.keys(result.order ?? {}).sort(), [...steps].sort(), `${scenario}: steps reported ${JSON.stringify(result.order)}`);
    for (const step of steps) assert.equal(result.order[step], true, `${scenario}: not played: ${step} ${JSON.stringify(result.order)}`);
  };
  const held = ["aHeldBeforeWorker", "aLeaseLapsed"];
  for (const [name, scenario, title, env, steps] of [
    ["F1", "kept-lock", "a worker dead before the lock: status keeps the plan unknown; recover gives it back only once the lock proves nothing started; the apply then dates at its own time", {}, ["firstWorkerDiedBeforeLock", "recoverMetHeldLock", "blockedAnsweredWhileHeld"]],
    ["F2", "kept-kill", "a worker dead before the lock, then the recover worker too: the plan stays unknown until recover decides under the lock", {}, ["firstWorkerDiedBeforeLock", "recoverWorkerDied"]],
    ["F3", "lapse-b-first", "a live server's lease lapses before its worker: the other server's status and apply never say nothing was written; one publication", {}, [...held, "bStatusWhileAPending", "bApplyWhileAPending"]],
    ["F4", "lapse-a-first", "a live server's lease lapses before its worker: recover fences the row under the lock, the late worker never runs, the apply sent then publishes", {}, [...held, "bStatusWhileAPending", "bRecoverWhileAPending", "lateWorkerDatedNothing"]],
    ["F5", "lapse-create", "a creation worker holds the lock while its server's lease lapses: no other answer says nothing was written; one publication", {}, ["aPausedUnderLock", "aLeaseLapsed", "bWhileAPaused"]],
    ["F6", "natural3", "applies from two servers and a status poller, without breakpoints: one publication each, honest answers", {}, []],
    ["F7", "cas-external", "an external write before the apply or before the exchange is never overwritten nor committed", {}, ["externalBeforeApply", "lateWriteBeforeExchange"]],
    ["F8", "i1-saturated", "I1: a dated attempt stopped before its effect is refused under the lock, its dates never published, and the full journal refuses a new plan honestly", {}, ["stoppedAfterDating", "resumeAfterClockMoved"]],
    ["F9", "in-progress-stuck", "an admission check that throws admits nothing: the other server applies at once", {}, ["aAdmissionThrew", "aAnsweredBeforeB"]],
    ["F9b", "in-progress-stuck", "the same for a creation", { FAM: "create" }, ["aAdmissionThrew", "aAnsweredBeforeB"]],
    ["F10", "unknown-not-masked", "an unknown publication stays unknown with its alert: neither status nor a new plan on the same note masks or closes it", {}, [...held, "secondPlanWhileAPending"]],
    ["F11", "double-recover", "a second recover decided on a stale read fences an apply admitted after the first: that apply gives the plan back, never leaves it applying with no worker", {}, ["lateFenceHeldBeforeFirstRecover", "applyAdmittedBeforeLateFence"]],
    ["F11b", "double-recover-same", "the same with both recovers and the apply in one server", {}, ["lateFenceHeldBeforeFirstRecover", "applyAdmittedBeforeLateFence"]],
    ["F12", "moved-before-superseded", "an apply superseded after its plan moved on (swept, recovered, admitted again) gives back only its own revision: the new admission is left as it is and publishes once", {}, ["cHeldBeforeWorker", "cSweptToUnknown", "recoveredUnderLock", "dAdmitted", "cRefusedAsSuperseded"]],
  ]) {
    await check(`${name} ${title}`, async () => {
      if (linuxOnly()) return "skipped";
      await frontier(scenario, env, steps);
    });
  }
} finally {
  const failed = outcomes.filter(outcome => !outcome.ok).length;
  const skipped = outcomes.filter(outcome => outcome.skipped).length;
  console.log(`dates at application: ${outcomes.length - failed - skipped} passed, ${skipped} skipped, ${failed} failed`);
}
