import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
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
  TMP: scratch, TEMP: scratch, TMPDIR: scratch, ...overrides,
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
async function freshReceipt() {
  const now = Date.now();
  const iso = epoch => new Date(epoch).toISOString();
  await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(now - 1_000), state: "ok", lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) } }));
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
  const start = Date.now();
  const planned = await call(instance, "obsidian_note_replace_plan", { path: relative, idempotencyKey: id, nextContent: next, expectedBeforeSha256: sha(current) });
  const end = Date.now();
  assert.ok(planned.body.planRef, JSON.stringify(planned.body));
  return { planned: planned.body, id, start, end };
}
async function applyReplacement(instance, planned, id) {
  await freshReceipt();
  const start = Date.now();
  const answer = await call(instance, "obsidian_note_replace_apply", { planRef: planned.planRef, idempotencyKey: id });
  return { answer: answer.body, start, end: Date.now() };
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

  // ---- L: the real server (Linux) ----
  await mkdir(path.join(vault, "Allowed"), { recursive: true });
  await mkdir(path.join(vault, ".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
  await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify(fdm));
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  await writeFile(path.join(vault, ".optimike-headless-test-vault"), vaultIdentity(vault) + "\n");
  await mkdir(staging, { recursive: true });
  await mkdir(saveJournal, { recursive: true });
  await freshReceipt();
  const linuxOnly = () => (linux ? undefined : "skipped");

  await check("L1 replacement: plan, 3 s, apply: the modification is the application time; the plan sealed the rest", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server();
    try {
      const relative = "Allowed/L1.md";
      const { planned, id, start: planStart, end: planEnd } = await replacementPlan(instance, relative, before, requested("After L1."));
      assert.equal(planned.dateRewrite?.datesSetAt, "apply", JSON.stringify(planned.dateRewrite));
      assert.equal(planned.dateRewrite.appliedAt, undefined, "a plan shows a preview");
      const preview = await planRow(idOf(planned));
      within(field(preview.nextContent, "updated_at"), planStart, planEnd, "preview");
      await wait(3_200);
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
      const seen = (await call(instance, "obsidian_note_replace_status", { planRef: planned.planRef, detail: "full" })).body;
      assert.equal(seen.outcome, "committed");
      assert.equal(seen.postflight?.status, "verified", JSON.stringify(seen.postflight));
      assert.deepEqual(seen.dateRewrite, rewrite);
      const row = await planRow(idOf(planned));
      assert.equal(row.afterSha256, sha(published), "the plan holds the published bytes");
      assert.equal(row.effectProof?.digest, sha(published));
      assert.equal(row.headlessDates.sealedSha256, sha(preview.nextContent));
      assert.equal(restore(sha(published)), published, "the save journal kept the published bytes");
      if (seen.afterProof?.details) assert.equal(seen.afterProof.details.sha256, sha(published));
    } finally { await instance.close(); }
  });

  await check("L2 replacement of a note without a creation field: it is added, the modification is the application time", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server();
    try {
      const relative = "Allowed/L2.md";
      const current = "---\nupdated_at: 2026-01-02T00:00:00\n---\nBefore.\n";
      const { planned, id } = await replacementPlan(instance, relative, current, "---\nupdated_at: 2026-01-02T00:00:00\n---\nAfter L2.\n");
      await wait(1_100);
      const { answer, start, end } = await applyReplacement(instance, planned, id);
      assert.equal(answer.outcome, "committed", JSON.stringify(answer));
      const published = await note(relative);
      within(field(published, "updated_at"), start, end, "modification");
      assert.ok(field(published, "created_at"), "creation added");
      assert.deepEqual(answer.dateRewrite.rewrittenFields.sort(), ["created_at", "updated_at"]);
      assert.equal(answer.dateRewrite.unchangedOtherwise, true);
    } finally { await instance.close(); }
  });

  await check("L3 creation: plan, 3 s, apply: creation and modification are the application time", async () => {
    if (linuxOnly()) return "skipped";
    const instance = await server();
    try {
      const relative = "Allowed/L3.md", id = key("L3"), content = "---\ntitle: New\n---\nCreated.\n";
      await freshReceipt();
      const planStart = Date.now();
      const planned = (await call(instance, "obsidian_note_create_plan", { path: relative, idempotencyKey: id, content })).body;
      const planEnd = Date.now();
      assert.ok(planned.planRef, JSON.stringify(planned));
      assert.equal(planned.dateRewrite?.datesSetAt, "apply", JSON.stringify(planned));
      await wait(3_200);
      await freshReceipt();
      const start = Date.now();
      const answer = (await call(instance, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey: id })).body;
      const end = Date.now();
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

  await check("L5 a stop between the recording and the publication: status and recovery reason on the recorded bytes", async () => {
    if (linuxOnly()) return "skipped";
    // a) the worker stops after the save journal kept both versions, before the exchange: the note is unchanged,
    // the plan holds the recorded bytes, and a later apply publishes those bytes, not new ones.
    const relative = "Allowed/L5.md";
    let planned, id, recorded;
    const stopping = await server({ OPTIMIKE_TEST_R3_CRASH: "after_replace_prepare" });
    try {
      ({ planned, id } = await replacementPlan(stopping, relative, before, requested("After L5.")));
      await wait(1_100);
      const { answer } = await applyReplacement(stopping, planned, id);
      assert.notEqual(answer.outcome, "committed", JSON.stringify(answer));
    } finally { await stopping.close(); }
    recorded = await planRow(idOf(planned));
    assert.ok(recorded.headlessDates, "the bytes were recorded before the effect");
    assert.equal(sha(recorded.nextContent), recorded.afterSha256);
    assert.equal(await note(relative), before, "no effect");
    assert.equal(restore(recorded.afterSha256), recorded.nextContent, "the save journal kept the recorded bytes");
    await wait(1_500);
    const resumed = await server();
    try {
      const seen = (await call(resumed, "obsidian_note_replace_status", { planRef: planned.planRef })).body;
      assert.equal(seen.dateRewrite?.resultSha256, recorded.afterSha256, JSON.stringify(seen));
      assert.equal(seen.dateRewrite.appliedAt, recorded.headlessDates.stampedAt);
      const { answer } = await applyReplacement(resumed, planned, id);
      assert.equal(answer.outcome, "committed", JSON.stringify(answer));
      assert.equal(await note(relative), recorded.nextContent, "the recorded bytes are published, not stamped again");
      assert.equal(answer.dateRewrite.resultSha256, sha(await note(relative)));
    } finally { await resumed.close(); }

    // b) the worker stops right after the exchange: recover settles on the recorded bytes, without a second write.
    const relativeB = "Allowed/L5b.md";
    let plannedB, idB;
    const exchanging = await server({ OPTIMIKE_TEST_R3_CRASH: "after_exchange" });
    try {
      ({ planned: plannedB, id: idB } = await replacementPlan(exchanging, relativeB, before, requested("After L5b.")));
      await wait(1_100);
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
      const seen = (await call(recovering, "obsidian_note_replace_status", { planRef: plannedB.planRef, detail: "full" })).body;
      assert.equal(seen.postflight?.status, "verified");
      assert.equal(seen.dateRewrite.resultSha256, sha(await note(relativeB)));
      if (seen.afterProof?.details) assert.equal(seen.afterProof.details.sha256, sha(await note(relativeB)));
    } finally { await recovering.close(); }
  });
} finally {
  const failed = outcomes.filter(outcome => !outcome.ok).length;
  const skipped = outcomes.filter(outcome => outcome.skipped).length;
  console.log(`dates at application: ${outcomes.length - failed - skipped} passed, ${skipped} skipped, ${failed} failed`);
}
