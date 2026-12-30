import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Replacement of an existing note without Obsidian (note-replace), on synthetic vaults only.
//   node scripts/test-headless-note-replace-publication.mjs [--only=B1,B4] [--scratch=<parent directory>]
// The real server runs over MCP stdio with its real write worker and the real save journal of this
// repository. The judge reads the vault and the save journal; it never writes through them, except to
// set up a journal state (maintenance, another generation, saturation) before a server starts.
// Linux only for the publication: the exchange that keeps the replaced file exists there. On another
// platform, B8 is played for real (refusal before any effect) and the Linux cases are reported SKIPPED.
const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = argument("only")?.split(",");
const wanted = name => !only || only.includes(name);
const linux = process.platform === "linux";

const scratch = await realpath(await mkdtemp(path.join(argument("scratch") ?? process.env.OPTIMIKE_TEST_SCRATCH ?? os.tmpdir(), "note-replace-")));
const state = path.join(scratch, "state");
process.env.LOCALAPPDATA = state;
process.env.XDG_STATE_HOME = state;
process.env.OPTIMIKE_TEST_HEADLESS_LOCK_ROOT = path.join(scratch, "lock-root");
process.env.NODE_ENV = "test";
const { Client } = await import("@modelcontextprotocol/client");
const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
const { syncVaultBinding } = await import("../dist/services/syncVaultBinding.js");
const { vaultIdentity } = await import("../dist/services/operations/filesystemVaultIdentity.js");

const repository = fileURLToPath(new URL("..", import.meta.url));
const entry = path.join(repository, "dist", "index.js");
const plugin = path.join(repository, "plugins", "optimike-save-journal");
const localRequire = createRequire(import.meta.url);
const { openJournal } = localRequire(path.join(plugin, "store.cjs"));
const { openReader } = localRequire(path.join(plugin, "reader.cjs"));
const vault = path.join(scratch, "vault");
const receipt = path.join(scratch, "receipt.json");
const faults = path.join(scratch, "faults");
const exchanges = path.join(scratch, "exchanges.log");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
let sequence = 0;
const key = label => `replace-${label}-${process.pid}-${++sequence}`;
const outcomes = [];

const env = r3Root => ({
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault,
  OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_API_KEY: "", OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
  OBSIDIAN_SYNC_HEARTBEAT_FILE: receipt, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-replace",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-replace",
  ...(r3Root ? { OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: r3Root } : {}),
  OPTIMIKE_VAULT_TIMEZONE: "UTC", TZ: "UTC", NODE_ENV: "test",
  // The default execution lease (30 s): no real-time deadline decides a nominal outcome here. R-lease controls its clock.
  MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off", MCP_TOOL_PROFILE: "full",
  MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "error", SEMANTIC_SEARCH_PREWARM: "false",
  LOCALAPPDATA: state, XDG_STATE_HOME: state, OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: path.join(scratch, "lock-root"),
  TMP: scratch, TEMP: scratch, TMPDIR: scratch,
  OPTIMIKE_TEST_HEADLESS_EXCHANGE_LOG: exchanges, OPTIMIKE_TEST_HEADLESS_FAULT_DIR: faults,
});

async function server(r3Root, overrides = {}) {
  let diagnostics = "";
  const variables = { ...process.env, ...env(r3Root), ...overrides };
  for (const [name, value] of Object.entries(variables)) if (value === undefined) delete variables[name];
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: scratch,
    env: variables, stderr: "pipe" });
  transport.stderr?.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-16384); });
  const client = new Client({ name: "synthetic-note-replace", version: "1" });
  await client.connect(transport);
  return { client, diagnostics: () => diagnostics, close: async () => { await client.close().catch(() => {}); } };
}

/** A server that must refuse to start, or that starts and stops at once (stdin closed): its exit status and output. */
function startup(r3Root, overrides = {}) {
  const variables = { ...process.env, ...env(r3Root), ...overrides };
  for (const [name, value] of Object.entries(variables)) if (value === undefined) delete variables[name];
  const probe = spawnSync(process.execPath, [entry], { cwd: scratch, input: "", encoding: "utf8", timeout: 60_000, env: variables });
  return { status: probe.status, output: probe.stdout + probe.stderr };
}

async function call(instance, name, args) {
  const result = await instance.client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? "";
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { error: Boolean(result.isError), body };
}
const plan = (instance, relative, idempotencyKey, nextContent, expectedBeforeSha256) =>
  call(instance, "obsidian_note_replace_plan", { path: relative, idempotencyKey, nextContent, expectedBeforeSha256 });
const apply = (instance, planned, idempotencyKey) => call(instance, "obsidian_note_replace_apply", { planRef: planned.planRef, idempotencyKey });
const status = (instance, planned) => call(instance, "obsidian_note_replace_status", { planRef: planned.planRef });
const recover = (instance, planned, idempotencyKey) => call(instance, "obsidian_note_replace_recover", { planRef: planned.planRef, idempotencyKey });
const reasonOf = result => result.body?.refusal?.reasonCode ?? result.body?.error?.details?.reasonCode;
const operationId = planned => planned.planRef.split(":").at(-1);

async function freshReceipt() {
  const now = Date.now();
  const iso = epoch => new Date(epoch).toISOString();
  await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(now - 1_000), state: "ok",
    lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) } }));
}
const note = relative => readFile(path.join(vault, relative)).catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
const exchangesAt = relative => (existsSync(exchanges) ? readFileSync(exchanges, "utf8").trim().split("\n").filter(Boolean) : [])
  .filter(line => line === path.join(vault, relative)).length;
const newRoot = async name => { const root = path.join(scratch, "r3-" + name); await mkdir(root, { recursive: true }); return root; };

/** The save journal's next write transaction fails as on a full disk; the ones after it work again. */
async function refusedOnce(journal, attempt) {
  const { DatabaseSync } = await import("node:sqlite");
  const exec = DatabaseSync.prototype.exec;
  try {
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === "BEGIN IMMEDIATE") { DatabaseSync.prototype.exec = exec; throw Object.assign(new Error("database or disk is full"), { errcode: 13 }); }
      return exec.call(this, sql);
    };
    assert.throws(attempt, { code: "JOURNAL_CAPACITY" });
  } finally { DatabaseSync.prototype.exec = exec; journal.close(); }
}
/** A save journal left saturated by a full disk, before a server starts. */
async function saturatedRoot(name) {
  const root = await newRoot(name);
  const journal = openJournal({ root, vault, syncRoots: [] });
  await refusedOnce(journal, () => journal.append({ path: "Big.md", event: "create", origin: "editor-save", bytes: Buffer.from("y".repeat(60_000)), observedMs: Date.now() }));
  return root;
}

/** Read-only judgement of a save journal: the plan's kept state, and the exact bytes it can restore. */
function journalOf(root) {
  const journal = openJournal({ root, vault, syncRoots: [] });
  const reader = openReader(journal.directory);
  const restore = hash => { try { return reader.restore(hash); } catch { return undefined; } };
  return {
    prepared: planId => journal.preparedStatus(planId),
    directory: journal.directory,
    restore,
    notices: () => journal.publicationsToVerify(),
    versionsAt: relative => [...reader.entries({ path: relative })].map(entry => entry.sha256),
    close: () => { reader.close(); journal.close(); },
  };
}

/** Diagnostic of a failure: the raw reason each unsettled plan holds in the server's plan journal (the receipt
 * normalizes it). Read only, after the servers of the case closed. */
async function rawPlanFailures() {
  const { DatabaseSync } = await import("node:sqlite");
  const lines = [];
  for (const file of (await readdir(state, { recursive: true })).filter(name => name.endsWith(".markdown-plans"))) {
    const db = new DatabaseSync(path.join(state, file), { readOnly: true });
    try {
      for (const row of db.prepare("SELECT payload_json FROM obsidian_note_replace_plans WHERE status IN ('applying', 'outcome_unknown')").all()) {
        const plan = JSON.parse(row.payload_json);
        lines.push(`RAW-PLAN ${plan.path} ${plan.status} failure=${JSON.stringify(plan.failure ?? null)}`);
      }
    } finally { db.close(); }
  }
  return lines.join("\n");
}

/** Same window as RECENT_WRITE_MS in src/services/operations/publicationJournalTrial.ts: a server's reconciliation does
 * not read a note whose mtime or ctime is younger than this. */
const RECENT_WRITE_MS = 2_000;
const clockModule = pathToFileURL(path.join(repository, "scripts", "headless-test-clock.mjs")).href;
/** The overrides of a server whose controlled clock (scripts/headless-test-clock.mjs) sees the note's last write, read
 * now from its mtime and ctime, at least RECENT_WRITE_MS old, so its startup reconciliation reads the note. Time is
 * advanced from the observed write, never waited (docs/testing.md, rule 6); the advance is bounded, past it the case fails. */
async function settledFor(relative, label) {
  const { mtimeMs, ctimeMs } = await stat(path.join(vault, relative));
  const offset = Math.max(0, Math.ceil(Math.max(mtimeMs, ctimeMs) + RECENT_WRITE_MS - Date.now()) + 1);
  assert.ok(offset <= RECENT_WRITE_MS + 1_000, `${relative} was written ${offset - RECENT_WRITE_MS - 1} ms after this process's clock: no bounded advance settles it`);
  const control = path.join(scratch, `clock-${label}.json`);
  await writeFile(control, JSON.stringify({ offset }));
  return { OPTIMIKE_TEST_CLOCK_CONTROL: control,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + clockModule].filter(Boolean).join(" ") };
}

let skippedBecause;
const skip = reason => { skippedBecause = reason; console.log("SKIP " + reason); };
async function check(name, run) {
  if (!wanted(name.split(" ")[0])) return;
  skippedBecause = undefined;
  try {
    await run();
    const skipped = skippedBecause !== undefined;
    outcomes.push({ name, ok: true, skipped });
    console.log((skipped ? "SKIPPED " : "PASS ") + name);
  } catch (error) {
    outcomes.push({ name, ok: false });
    console.log("FAIL " + name + "\n" + (error.stack ?? error));
    console.log(await rawPlanFailures().catch(failure => "RAW-PLAN unreadable: " + failure.message));
    process.exitCode = 1;
  }
}

/** A note with known bytes, then a sealed replacement of it. */
async function planned(instance, relative, before, after) {
  await writeFile(path.join(vault, relative), before);
  await freshReceipt();
  const id = key(path.basename(relative, ".md"));
  const result = await plan(instance, relative, id, after, sha(before));
  assert.ok(result.body.planRef, JSON.stringify(result.body));
  return { planned: result.body, id };
}

/** A refusal before any effect: the note keeps its bytes, nothing was exchanged, and the journal kept no plan. */
async function refusedBeforeEffect(answer, relative, before, root, planId) {
  assert.equal(answer.body.outcome, "rejected", JSON.stringify(answer.body));
  assert.deepEqual(await note(relative), Buffer.from(before));
  assert.equal(exchangesAt(relative), 0);
  if (root) {
    const judge = journalOf(root);
    try { assert.equal(judge.prepared(planId), null, "no receipt was given"); } finally { judge.close(); }
  }
}

/** The staging files next to the notes that hold exactly these bytes (vault-relative paths). */
async function stagesHolding(bytes) {
  const found = [];
  for (const name of (await readdir(path.join(vault, "Allowed"))).filter(name => name.startsWith(".optimike-"))) {
    if ((await readFile(path.join(vault, "Allowed", name))).equals(Buffer.from(bytes))) found.push("Allowed/" + name);
  }
  return found;
}
/** The worker's journal (R2). */
async function workerJournal(readOnly) {
  const file = (await readdir(state, { recursive: true })).find(name => path.basename(name) === vaultIdentity(vault) + ".sqlite");
  const { DatabaseSync } = await import("node:sqlite");
  return new DatabaseSync(path.join(state, file), { readOnly });
}
/** The worker's pending reservations, read only. */
async function pendingReservations() {
  const db = await workerJournal(true);
  try { return db.prepare("SELECT operation_id FROM headless_file_reservations").all().length; } finally { db.close(); }
}
/** Sets the bytes the save journal keeps under `hash` (a damaged copy, then the copy back); no server runs. */
async function setKeptBytes(root, hash, bytes) {
  const known = openJournal({ root, vault, syncRoots: [] });
  let file;
  try { file = path.join(known.directory, (await readdir(known.directory)).find(name => /^journal-generation-\d+\.sqlite$/u.test(name))); }
  finally { known.close(); }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  try { return Number(db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(Buffer.from(bytes), hash).changes); } finally { db.close(); }
}
/** A write lands in the window, then the worker stops right after the exchange: the displaced file holds `external`. */
async function stopAfterExchange(root, relative, before, after, external, overrides = {}) {
  const stopping = await server(root, { ...overrides, OPTIMIKE_TEST_R3_CRASH: "after_exchange" });
  try {
    const { planned: p, id } = await planned(stopping, relative, before, after);
    if (external !== undefined) await writeFile(path.join(faults, "before-exchange"), external);
    await apply(stopping, p, id).catch(() => undefined);
    assert.equal(existsSync(path.join(faults, "before-exchange")), false, "the seam ran");
    return { p, id };
  } finally { await rm(path.join(faults, "before-exchange"), { force: true }); await stopping.close(); }
}

const linuxOnly = () => { if (!linux) { skip("the publication needs the Linux exchange (renameat2); B8 covers this platform"); return true; } return false; };

try {
  await mkdir(path.join(vault, "Allowed"), { recursive: true });
  // The date manager the planner requires; its filter leaves Allowed/ unmanaged, so the sealed bytes are
  // exactly the requested content.
  await mkdir(path.join(vault, ".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
  await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify({
    enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
    dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "Allowed", hashTrackingMode: "both" }));
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  await mkdir(faults, { recursive: true });
  await writeFile(path.join(vault, ".optimike-headless-test-vault"), vaultIdentity(vault) + "\n");
  await freshReceipt();

  await check("B1 apply note-replace on an existing note commits the sealed bytes with one exchange", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("b1");
    const instance = await server(root);
    try {
      const relative = "Allowed/B1.md", before = "Before B1.\n", after = "After B1.\n";
      const { planned: p, id } = await planned(instance, relative, before, after);
      const answer = await apply(instance, p, id);
      assert.equal(answer.body.outcome, "committed", JSON.stringify(answer.body));
      assert.deepEqual(await note(relative), Buffer.from(after));
      assert.equal(exchangesAt(relative), 1);
      // The commit is the save journal's confirmation, not the worker's alone (A2 of the counter-review).
      const judge = journalOf(root);
      try {
        const kept = judge.prepared(operationId(p));
        assert.equal(kept?.state, "published", JSON.stringify(kept));
        assert.equal(kept.copy, "intact");
        assert.deepEqual(judge.restore(sha(before)), Buffer.from(before));
      } finally { judge.close(); }
    } finally { await instance.close(); }
  });

  await check("B2 a stop after the save journal preparation leaves the note intact and both copies restorable; recover refuses the plan under the lock, with no effect", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("b2");
    const relative = "Allowed/B2.md", before = "Before B2.\n", after = "After B2.\n";
    let p, id;
    const stopping = await server(root, { OPTIMIKE_TEST_R3_CRASH: "after_replace_prepare" });
    try {
      ({ planned: p, id } = await planned(stopping, relative, before, after));
      const answer = await apply(stopping, p, id);
      assert.notEqual(answer.body.outcome, "committed", JSON.stringify(answer.body));
    } finally { await stopping.close(); }
    assert.deepEqual(await note(relative), Buffer.from(before));
    assert.equal(exchangesAt(relative), 0);
    const judge = journalOf(root);
    try {
      assert.equal(judge.prepared(operationId(p))?.copy, "intact");
      assert.deepEqual(judge.restore(sha(after)), Buffer.from(after));
      assert.deepEqual(judge.restore(sha(before)), Buffer.from(before));
    } finally { judge.close(); }
    const resumed = await server(root);
    try {
      await freshReceipt();
      // The stopped worker had taken its dates and kept its copy: the outcome stays unknown until recover decides under
      // the lock that nothing was written. A plan is dated once, so it is refused (plan again), never resumed.
      assert.equal((await status(resumed, p)).body.outcome, "outcome_unknown");
      const answer = await recover(resumed, p, id);
      assert.equal(answer.body.outcome, "rejected", JSON.stringify(answer.body));
      assert.equal(reasonOf(answer), "dated_attempt_stopped");
      assert.equal(answer.body.refusal?.mutationMayHaveApplied, false);
      assert.deepEqual(await note(relative), Buffer.from(before));
      assert.equal(exchangesAt(relative), 0);
      const again = await apply(resumed, p, id);
      assert.equal(again.body.outcome, "rejected", JSON.stringify(again.body));
      assert.equal(exchangesAt(relative), 0);
    } finally { await resumed.close(); }
    const kept = journalOf(root);
    try {
      assert.ok(kept.prepared(operationId(p))?.abandonedAt, "the stopped attempt's copy is abandoned, never published");
      assert.deepEqual(kept.restore(sha(after)), Buffer.from(after));
    } finally { kept.close(); }
  });

  await check("B3 after committed, the save journal restores exactly the replaced version", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("b3");
    const instance = await server(root);
    const relative = "Allowed/B3.md", before = "Before B3, only here.\n", after = "After B3.\n";
    try {
      const { planned: p, id } = await planned(instance, relative, before, after);
      assert.equal((await apply(instance, p, id)).body.outcome, "committed");
    } finally { await instance.close(); }
    const judge = journalOf(root);
    try { assert.deepEqual(judge.restore(sha(before)), Buffer.from(before)); } finally { judge.close(); }
  });

  await check("B4 a write landing between the last check and the exchange is never committed, stays restorable and opens the notice", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("b4");
    const instance = await server(root);
    const relative = "Allowed/B4.md", before = "Before B4.\n", after = "After B4.\n", external = "A person saved this.\n";
    let p;
    try {
      let id;
      ({ planned: p, id } = await planned(instance, relative, before, after));
      // Test seam (NODE_ENV=test): the worker writes these bytes to the note right before its exchange.
      await writeFile(path.join(faults, "before-exchange"), external);
      const answer = await apply(instance, p, id);
      assert.notEqual(answer.body.outcome, "committed", JSON.stringify(answer.body));
      assert.equal(answer.body.outcome, "conflict", JSON.stringify(answer.body));
      assert.equal(existsSync(path.join(faults, "before-exchange")), false, "the seam ran");
      assert.notEqual((await status(instance, p)).body.outcome, "committed");
      // The displaced version also stays on disk under the staging name, and the receipt names that file.
      const kept = await stagesHolding(external);
      assert.equal(kept.length, 1, "the displaced file keeps its staging name");
      assert.equal(answer.body.refusal?.reasonCode, "displaced_version_kept", JSON.stringify(answer.body));
      assert.equal(answer.body.refusal?.keptFile, kept[0], JSON.stringify(answer.body));
    } finally { await rm(path.join(faults, "before-exchange"), { force: true }); await instance.close(); }
    const judge = journalOf(root);
    try {
      assert.deepEqual(judge.restore(sha(external)), Buffer.from(external), "the external version is kept exactly");
      assert.ok(judge.notices().some(notice => notice.planId === operationId(p)), JSON.stringify(judge.notices()));
    } finally { judge.close(); }
  });

  await check("B5 a stop after the exchange (before settle), then after settle (before confirmation), commits without a second write", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("b5");
    for (const [point, relative] of [["after_exchange", "Allowed/B5-exchange.md"], ["after_stage_removed", "Allowed/B5-removed.md"], ["after_publication", "Allowed/B5-confirm.md"]]) {
      const before = "Before " + point + ".\n", after = "After " + point + ".\n";
      let p;
      const stopping = await server(root, { OPTIMIKE_TEST_R3_CRASH: point });
      try {
        let id;
        ({ planned: p, id } = await planned(stopping, relative, before, after));
        await apply(stopping, p, id).catch(() => undefined);
      } finally { await stopping.close(); }
      // A new server activates: startup recovery settles an exchange its worker did not settle.
      const restarted = await server(root);
      try {
        const answer = await status(restarted, p);
        assert.equal(answer.body.outcome, "committed", point + " " + JSON.stringify(answer.body));
      } finally { await restarted.close(); }
      assert.deepEqual(await note(relative), Buffer.from(after));
      assert.equal(exchangesAt(relative), 1, point);
      const judge = journalOf(root);
      try {
        const kept = judge.prepared(operationId(p));
        assert.equal(kept.state, "published", point + " " + JSON.stringify(kept));
        assert.equal(kept.abandonedAt, undefined);
        assert.ok(!judge.notices().some(notice => notice.planId === operationId(p)), "no false never-published notice");
      } finally { judge.close(); }
    }
  });

  await check("B6 a version replacing the note before the confirmation leaves the plan unknown, the notice durable and the copy exact", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("b6");
    const relative = "Allowed/B6.md", before = "Before B6.\n", after = "After B6.\n", later = "Sync brought this.\n";
    let p;
    const stopping = await server(root, { OPTIMIKE_TEST_R3_CRASH: "after_publication" });
    try {
      let id;
      ({ planned: p, id } = await planned(stopping, relative, before, after));
      await apply(stopping, p, id).catch(() => undefined);
    } finally { await stopping.close(); }
    await writeFile(path.join(vault, relative), later);
    const restarted = await server(root);
    try {
      const answer = await status(restarted, p);
      assert.equal(answer.body.outcome, "outcome_unknown", JSON.stringify(answer.body));
    } finally { await restarted.close(); }
    // The other version is observed by a startup reconciliation that reads the note once its write is RECENT_WRITE_MS
    // old; the restarted server above may start within that window. The next one starts with its clock past it.
    const again = await server(root, await settledFor(relative, "b6"));
    await again.close();
    const judge = journalOf(root);
    try {
      const observed = judge.prepared(operationId(p));
      assert.ok(observed?.state === "diverged" && judge.versionsAt(relative).includes(sha(later)),
        `the save journal never observed the version that replaced ${relative} (state ${observed?.state}, versions ` +
        `${JSON.stringify(judge.versionsAt(relative))}, expected ${sha(later)}): no startup reconciliation read it, ` +
        `each server started within RECENT_WRITE_MS of the write`);
      assert.ok(judge.notices().some(notice => notice.planId === operationId(p)), "the notice survives restarts");
      assert.equal(judge.prepared(operationId(p)).abandonedAt, undefined);
      assert.deepEqual(judge.restore(sha(after)), Buffer.from(after));
    } finally { judge.close(); }
    assert.deepEqual(await note(relative), Buffer.from(later), "nothing was written again");
  });

  await check("B3b a base the save journal already knows, whose kept bytes are damaged, refuses before any effect", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("b3b");
    const relative = "Allowed/B3b.md", before = "Before B3b, seen before.\n";
    await writeFile(path.join(vault, relative), before);
    const known = openJournal({ root, vault, syncRoots: [] });
    let file;
    try {
      known.reconcile(relative, Buffer.from(before));
      file = path.join(known.directory, (await readdir(known.directory)).find(name => /^journal-generation-\d+\.sqlite$/u.test(name)));
    } finally { known.close(); }
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file);
    try { assert.equal(db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(Buffer.from("damaged\n"), sha(before)).changes, 1); }
    finally { db.close(); }
    const instance = await server(root);
    try {
      const { planned: p, id } = await planned(instance, relative, before, "After B3b.\n");
      const answer = await apply(instance, p, id);
      assert.equal(reasonOf(answer), "save_journal_prepare_refused", JSON.stringify(answer.body));
      assert.equal(answer.body.outcome, "rejected");
      assert.deepEqual(await note(relative), Buffer.from(before));
      assert.equal(exchangesAt(relative), 0);
    } finally { await instance.close(); }
  });

  await check("B10 a write in the window, then a stop right after the exchange: recovery keeps the displaced version and never commits", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("b10");
    const relative = "Allowed/B10.md", before = "Before B10.\n", after = "After B10.\n", external = "A person saved B10.\n";
    let p;
    const stopping = await server(root, { OPTIMIKE_TEST_R3_CRASH: "after_exchange" });
    try {
      let id;
      ({ planned: p, id } = await planned(stopping, relative, before, after));
      await writeFile(path.join(faults, "before-exchange"), external);
      await apply(stopping, p, id).catch(() => undefined);
      assert.equal(existsSync(path.join(faults, "before-exchange")), false, "the seam ran");
    } finally { await rm(path.join(faults, "before-exchange"), { force: true }); await stopping.close(); }
    const restarted = await server(root);
    try {
      const answer = await status(restarted, p);
      assert.notEqual(answer.body.outcome, "committed", JSON.stringify(answer.body));
      assert.equal(answer.body.outcome, "conflict", JSON.stringify(answer.body));
    } finally { await restarted.close(); }
    const kept = [];
    for (const name of (await readdir(path.join(vault, "Allowed"))).filter(name => name.startsWith(".optimike-"))) {
      if ((await readFile(path.join(vault, "Allowed", name))).equals(Buffer.from(external))) kept.push(name);
    }
    assert.equal(kept.length, 1, "the displaced file keeps its staging name");
    const judge = journalOf(root);
    try {
      assert.deepEqual(judge.restore(sha(external)), Buffer.from(external), "the external version is kept exactly");
      assert.ok(judge.notices().some(notice => notice.planId === operationId(p)), JSON.stringify(judge.notices()));
    } finally { judge.close(); }
    await rm(path.join(vault, "Allowed", kept[0]));
  });

  await check("B7 cold: a closed maintenance and another installed generation refuse before any effect", async () => {
    if (linuxOnly()) return;
    const closed = await newRoot("b7-maintenance");
    const journal = openJournal({ root: closed, vault, syncRoots: [] });
    try { journal.closeAdmissions(); } finally { journal.close(); }
    const other = await newRoot("b7-generation");
    openJournal({ root: other, vault, syncRoots: [], generation: 2 }).close();
    for (const [root, relative] of [[closed, "Allowed/B7-maintenance.md"], [other, "Allowed/B7-generation.md"]]) {
      const instance = await server(root);
      try {
        const before = "Before B7.\n";
        const { planned: p, id } = await planned(instance, relative, before, "After B7.\n");
        const answer = await apply(instance, p, id);
        assert.equal(reasonOf(answer), "save_journal_prepare_refused", JSON.stringify(answer.body));
        await refusedBeforeEffect(answer, relative, before);
      } finally { await instance.close(); }
    }
    const judge = journalOf(closed);
    judge.close();
    assert.throws(() => openJournal({ root: other, vault, syncRoots: [] }), { code: "GENERATION_TRANSITION_UNQUALIFIED" });
  });

  await check("B8 a platform without the exchange refuses before any effect", async () => {
    const root = await newRoot("b8");
    // On Linux, the test seam stands for a platform without renameat2; elsewhere the refusal is real.
    const instance = await server(root, linux ? { OPTIMIKE_TEST_HEADLESS_NO_EXCHANGE: "1" } : {});
    try {
      const relative = "Allowed/B8.md", before = "Before B8.\n";
      const { planned: p, id } = await planned(instance, relative, before, "After B8.\n");
      const answer = await apply(instance, p, id);
      assert.equal(reasonOf(answer), "headless_atomic_exchange_unavailable", JSON.stringify(answer.body));
      await refusedBeforeEffect(answer, relative, before, root, operationId(p));
    } finally { await instance.close(); }
  });

  await check("B9 a save journal absent, saturated or inside the vault refuses before any effect", async () => {
    if (linuxOnly()) return;
    const saturated = await saturatedRoot("b9-saturated");
    const inVault = path.join(vault, "journal-in-vault");
    await mkdir(inVault, { recursive: true });
    const absent = startup(undefined);
    assert.notEqual(absent.status, 0, "a server publishing note-replace without the save journal must not start");
    assert.match(absent.output, /headless_replace_save_journal_unset/u, absent.output.slice(-2000));
    for (const [label, root, reason] of [["saturated", saturated, "save_journal_prepare_refused"],
      ["in-vault", inVault, "save_journal_prepare_refused"]]) {
      const instance = await server(root);
      try {
        const relative = `Allowed/B9-${label}.md`, before = "Before B9.\n";
        const { planned: p, id } = await planned(instance, relative, before, "After B9.\n");
        const answer = await apply(instance, p, id);
        assert.equal(reasonOf(answer), reason, label + " " + JSON.stringify(answer.body));
        await refusedBeforeEffect(answer, relative, before, label === "saturated" ? root : undefined, operationId(p));
      } finally { await instance.close(); }
    }
    assert.deepEqual(await readdir(inVault), [], "nothing was written in the vault for the journal");
  });

  await check("R-size a note over the 2 MiB recovery limit is refused before any effect", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("size");
    const instance = await server(root);
    try {
      const relative = "Allowed/Large.md", before = "x".repeat(2 * 1024 * 1024 + 1) + "\n";
      const { planned: p, id } = await planned(instance, relative, before, "Small now.\n");
      const answer = await apply(instance, p, id);
      assert.equal(reasonOf(answer), "headless_before_image_capacity", JSON.stringify(answer.body));
      await refusedBeforeEffect(answer, relative, before, root, operationId(p));
    } finally { await instance.close(); }
  });

  await check("R-surface only note-replace apply and recover are published: no patch, delete or move tool; without the option neither", async () => {
    const instance = await server(await newRoot("surface"));
    try {
      const names = new Set((await instance.client.listTools()).tools.map(item => item.name));
      assert.ok(names.has("obsidian_note_replace_apply"));
      assert.ok(names.has("obsidian_note_replace_recover"));
      for (const name of ["obsidian_text_patch_apply", "obsidian_frontmatter_patch_apply",
        "obsidian_note_delete_apply", "obsidian_note_move_apply"]) assert.ok(!names.has(name), name);
    } finally { await instance.close(); }
    const off = await server(undefined, { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: undefined, OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: undefined });
    try {
      const names = new Set((await off.client.listTools()).tools.map(item => item.name));
      assert.ok(names.has("obsidian_note_replace_plan") && !names.has("obsidian_note_replace_apply") && !names.has("obsidian_note_replace_recover"));
    } finally { await off.close(); }
  });

  await check("X1 a write in the window, a stop right after the exchange, then a restart without the save journal setting: the displaced version survives and is never committed", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("x1");
    const relative = "Allowed/X1.md", before = "Before X1.\n", after = "After X1.\n", external = "A person saved X1.\n";
    const { p } = await stopAfterExchange(root, relative, before, after, external);
    assert.equal((await stagesHolding(external)).length, 1, "the displaced file holds the other version");
    // The option stays on, the save journal setting is missing: the server refuses to start, or its recovery keeps the
    // displaced file and the reservation. Either way the other version is still there.
    const between = startup(undefined);
    if (between.status !== 0) assert.match(between.output, /headless_replace_save_journal_unset/u, between.output.slice(-2000));
    assert.equal((await stagesHolding(external)).length, 1, "the restart without the save journal kept the displaced file");
    const restarted = await server(root);
    try {
      const answer = await status(restarted, p);
      assert.equal(answer.body.outcome, "conflict", JSON.stringify(answer.body));
    } finally { await restarted.close(); }
    const kept = await stagesHolding(external);
    assert.equal(kept.length, 1, "the displaced file keeps its staging name");
    const judge = journalOf(root);
    try {
      assert.deepEqual(judge.restore(sha(external)), Buffer.from(external), "the external version is kept exactly");
      assert.ok(judge.notices().some(notice => notice.planId === operationId(p)), JSON.stringify(judge.notices()));
    } finally { judge.close(); }
    await rm(path.join(vault, kept[0]));
  });

  await check("X1b a stop right after the exchange, a restart with the option off, then on again: the displaced file is kept and named", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("x1b");
    const relative = "Allowed/X1b.md", before = "Before X1b.\n", after = "After X1b.\n", external = "A person saved X1b.\n";
    const { p } = await stopAfterExchange(root, relative, before, after, external);
    const off = await server(root, { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: undefined, OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: undefined });
    try { assert.notEqual((await status(off, p)).body.outcome, "committed"); } finally { await off.close(); }
    assert.equal((await stagesHolding(external)).length, 1, "the option off kept the displaced file");
    const on = await server(root);
    let answer;
    try { answer = await status(on, p); } finally { await on.close(); }
    const kept = await stagesHolding(external);
    assert.equal(answer.body.outcome, "conflict", JSON.stringify(answer.body));
    assert.equal(kept.length, 1);
    assert.equal(answer.body.refusal?.keptFile, kept[0], JSON.stringify(answer.body));
    await rm(path.join(vault, kept[0]));
  });

  await check("X2 a stop while the staging file is written (Z6): the receipt proves the note untouched, and the fragment is never a version of the note", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("x2");
    const relative = "Allowed/X2.md", before = "Before X2, the version on disk.\n", after = "After X2, the sealed bytes of the plan.\n";
    const fragment = Buffer.from(after).subarray(0, Buffer.byteLength(after) >> 1);
    let p;
    const stopping = await server(root, { OPTIMIKE_TEST_R3_CRASH: "during_stage_write" });
    try {
      let id;
      ({ planned: p, id } = await planned(stopping, relative, before, after));
      await apply(stopping, p, id).catch(() => undefined);
    } finally { await stopping.close(); }
    assert.equal((await stagesHolding(fragment)).length, 1, "the worker stopped while writing the staging file");
    const restarted = await server(root);
    let answer;
    try { answer = await status(restarted, p); } finally { await restarted.close(); }
    // No exchange ran (no durable staged mark): the receipt says so, and the fragment, a prefix of the sealed bytes the
    // save journal keeps, leaves the vault without loss.
    assert.equal(answer.body.outcome, "rejected", JSON.stringify(answer.body));
    assert.equal(answer.body.refusal?.mutationMayHaveApplied, false);
    assert.deepEqual(await stagesHolding(fragment), [], "the fragment leaves the vault on the save journal's proof");
    assert.deepEqual(await note(relative), Buffer.from(before), "the note was never changed");
    assert.equal(exchangesAt(relative), 0);
    const judge = journalOf(root);
    try {
      assert.equal(judge.restore(sha(fragment)) ?? null, null, "the fragment is not a version of the note");
      assert.deepEqual(judge.restore(sha(after)), Buffer.from(after), "the sealed bytes it was cut from stay kept");
      assert.ok(!judge.notices().some(notice => notice.planId === operationId(p)), JSON.stringify(judge.notices()));
    } finally { judge.close(); }
  });

  await check("X3 a stop right after the exchange is settled on the same server by recover, never by status", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("x3");
    const relative = "Allowed/X3.md", before = "Before X3.\n", after = "After X3.\n";
    const instance = await server(root, { OPTIMIKE_TEST_R3_CRASH: "after_exchange" });
    let p;
    try {
      let id;
      ({ planned: p, id } = await planned(instance, relative, before, after));
      assert.equal((await apply(instance, p, id)).body.outcome, "outcome_unknown");
      const read = await status(instance, p);
      assert.equal(read.body.outcome, "outcome_unknown", JSON.stringify(read.body));
      assert.match(read.body.refusal?.message ?? "", /obsidian_note_replace_recover/u, JSON.stringify(read.body));
      const settled = await recover(instance, p, id);
      assert.equal(settled.body.outcome, "committed", JSON.stringify(settled.body));
      assert.equal((await status(instance, p)).body.outcome, "committed");
    } finally { await instance.close(); }
    assert.deepEqual(await note(relative), Buffer.from(after));
    assert.equal(exchangesAt(relative), 1, "no second write");
    assert.deepEqual(await stagesHolding(before), [], "the replaced version left the vault only once the save journal proved its copy");
    const judge = journalOf(root);
    try {
      assert.equal(judge.prepared(operationId(p))?.state, "published");
      assert.deepEqual(judge.restore(sha(before)), Buffer.from(before));
    } finally { judge.close(); }
  });

  await check("X4 a filesystem that refuses the exchange at the call leaves no staging file and no reservation", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("x4");
    const relative = "Allowed/X4.md", before = "Before X4.\n", after = "After X4.\n";
    const instance = await server(root, { OPTIMIKE_TEST_HEADLESS_EXCHANGE_ERRNO: "EINVAL" });
    let p;
    try {
      let id;
      ({ planned: p, id } = await planned(instance, relative, before, after));
      const answer = await apply(instance, p, id);
      assert.equal(reasonOf(answer), "headless_atomic_exchange_unavailable", JSON.stringify(answer.body));
      assert.equal(answer.body.outcome, "rejected");
      assert.equal(answer.body.refusal?.mutationMayHaveApplied, false);
      assert.deepEqual(await stagesHolding(after), [], "no staging file is left in the vault");
      assert.equal(await pendingReservations(), 0, "no worker reservation stays applying");
    } finally { await instance.close(); }
    assert.deepEqual(await note(relative), Buffer.from(before));
    assert.equal(exchangesAt(relative), 0);
    const judge = journalOf(root);
    try { assert.ok(!judge.notices().some(notice => notice.planId === operationId(p)), JSON.stringify(judge.notices())); } finally { judge.close(); }
  });

  await check("X5 a lost worker state: the staging file of the interrupted replacement is kept and reported at startup", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("x5");
    const relative = "Allowed/X5.md", before = "Before X5.\n", after = "After X5.\n", external = "A person saved X5.\n";
    await stopAfterExchange(root, relative, before, after, external);
    const [orphan] = await stagesHolding(external);
    assert.ok(orphan);
    const lost = path.join(scratch, "state-lost");
    const restarted = startup(root, { LOCALAPPDATA: lost, XDG_STATE_HOME: lost, OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: path.join(scratch, "lock-root-lost") });
    assert.equal(restarted.status, 0, restarted.output.slice(-2000));
    assert.ok(restarted.output.includes(orphan), "the startup names the kept staging file\n" + restarted.output.slice(-2000));
    assert.deepEqual(await stagesHolding(external), [orphan], "never removed");
    await rm(path.join(vault, orphan));
  });

  // The version a person saves between the last check and the exchange leaves the note: the save journal opens a loss
  // that names it (its digest, never the agent's version), lasting and restorable, whether or not the worker stops there.
  const displacedLosses = async (root, relative) => {
    const instance = await server(root);
    try {
      const body = (await call(instance, "obsidian_save_journal_alerts", { state: "open", limit: 200 })).body;
      return await displacedLossesOf(instance, body, relative);
    } finally { await instance.close(); }
  };
  const displacedLossesOf = async (instance, body, relative) => {
    assert.ok(Array.isArray(body.losses), JSON.stringify(body));
    const losses = body.losses.filter(loss => loss.path === relative);
    return Promise.all(losses.map(async loss => ({ alertId: loss.alertId, sha256: loss.report.sha256, reasonCode: loss.reasonCode,
      planId: loss.report.displacedByPlanId,
      identicalContentAt: loss.report.identicalContentAt,
      restored: (await call(instance, "obsidian_save_journal_alerts", { alertId: loss.alertId, includeBytes: true })).body.restored })));
  };
  const namesDisplaced = (losses, external, p) => {
    assert.equal(losses.length, 1, "one alert names the displaced version: " + JSON.stringify(losses));
    const [loss] = losses;
    assert.match(loss.alertId, /^loss:[1-9]\d*:[1-9]\d*$/u);
    assert.equal(loss.sha256, sha(external), "the alert names the person's version, not the agent's");
    assert.equal(loss.reasonCode, "displaced-by-agent-write");
    if (p) assert.equal(loss.planId, operationId(p), "the alert names the plan whose exchange took it out");
    assert.equal(loss.identicalContentAt, undefined, "no note holds that version any more");
    assert.equal(loss.restored?.verified, true, JSON.stringify(loss.restored));
    assert.deepEqual(Buffer.from(loss.restored.base64, "base64"), Buffer.from(external), "restorable byte for byte");
    return loss.alertId;
  };

  await check("X6 a displaced version the save journal fails to record keeps its replacement to settle, until its alert is open", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("x6");
    const relative = "Allowed/X6.md", other = "Allowed/X6-next.md", before = "Before X6.\n", after = "After X6.\n";
    const external = "A person saved X6.\n";
    const instance = await server(root);
    try {
      const { planned: p, id } = await planned(instance, relative, before, after);
      await writeFile(path.join(faults, "fail-capture"), "");
      await writeFile(path.join(faults, "before-exchange"), external);
      const answer = await apply(instance, p, id);
      const kept = await stagesHolding(external);
      assert.equal(kept.length, 1);
      const unsettled = async body => {
        assert.equal(body.outcome, "outcome_unknown", JSON.stringify(body));
        assert.equal(body.refusal?.reasonCode, "displaced_version_kept_on_disk", JSON.stringify(body));
        assert.equal(body.refusal?.keptFile, kept[0]);
        assert.equal(await pendingReservations(), 1, "the replacement stays to settle");
        assert.deepEqual(await stagesHolding(external), kept, "the kept file is not touched");
        assert.deepEqual(await note(relative), Buffer.from(after), "nor the note");
      };
      await unsettled(answer.body);
      const judge = journalOf(root);
      try { assert.equal(judge.restore(sha(external)) ?? null, null, "the capture really failed"); } finally { judge.close(); }
      await unsettled((await recover(instance, p, id)).body);
      // Another replacement first settles this one: while it cannot, it is refused before any effect, and says why.
      const next = await planned(instance, other, before, after);
      const refusedNext = await apply(instance, next.planned, next.id);
      assert.equal(refusedNext.body.outcome, "rejected", JSON.stringify(refusedNext.body));
      assert.equal(refusedNext.body.refusal?.reasonCode, "headless_replace_previous_unsettled", JSON.stringify(refusedNext.body));
      assert.equal(refusedNext.body.refusal?.mutationMayHaveApplied, false);
      assert.deepEqual(await note(other), Buffer.from(before));
      await unsettled((await status(instance, p)).body);
      // The save journal answers again.
      await rm(path.join(faults, "fail-capture"), { force: true });
      const settled = await recover(instance, p, id);
      assert.equal(settled.body.outcome, "conflict", JSON.stringify(settled.body));
      assert.equal(settled.body.refusal?.reasonCode, "displaced_version_kept");
      assert.deepEqual(await stagesHolding(external), kept);
      assert.equal(await pendingReservations(), 0);
      const open = (await call(instance, "obsidian_save_journal_alerts", { state: "open", limit: 200 })).body;
      namesDisplaced(await displacedLossesOf(instance, open, relative), external, p);
      await freshReceipt();
      const againId = key("X6-again");
      const again = await plan(instance, other, againId, after, sha(before));
      assert.equal((await apply(instance, again.body, againId)).body.outcome, "committed", "replacements start again");
      await rm(path.join(vault, kept[0]));
    } finally {
      await rm(path.join(faults, "fail-capture"), { force: true });
      await rm(path.join(faults, "before-exchange"), { force: true });
      await instance.close();
    }
  });

  await check("X7 the vault marker binds publication to the test vault: a marker copied from another vault is refused", async () => {
    if (linuxOnly()) return;
    const marker = path.join(vault, ".optimike-headless-test-vault");
    const other = path.join(scratch, "vault-other");
    await mkdir(path.join(other, "Allowed"), { recursive: true });
    await copyFile(marker, path.join(other, ".optimike-headless-test-vault"));
    const elsewhere = await server(await newRoot("x7-other"), { OBSIDIAN_VAULT: other });
    try {
      const names = new Set((await elsewhere.client.listTools()).tools.map(item => item.name));
      assert.ok(names.has("obsidian_note_replace_plan") && !names.has("obsidian_note_replace_apply"), [...names].join(","));
    } finally { await elsewhere.close(); }
    // Checked again by the worker under the vault lock, before the save journal is prepared.
    const root = await newRoot("x7");
    const instance = await server(root);
    const relative = "Allowed/X7.md", before = "Before X7.\n";
    try {
      const { planned: p, id } = await planned(instance, relative, before, "After X7.\n");
      await writeFile(marker, vaultIdentity(other) + "\n");
      const answer = await apply(instance, p, id);
      assert.equal(reasonOf(answer), "headless_replace_vault_unmarked", JSON.stringify(answer.body) + "\n" + instance.diagnostics());
      await refusedBeforeEffect(answer, relative, before, root, operationId(p));
    } finally {
      await writeFile(marker, vaultIdentity(vault) + "\n");
      await instance.close();
    }
  });

  await check("Y8 a version displaced by the exchange is kept as a version even when the note is back to the replaced bytes", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("y8");
    const relative = "Allowed/Y8.md", before = "Before Y8.\n", after = "After Y8.\n", external = "A person saved Y8, a whole version.\n";
    const { p } = await stopAfterExchange(root, relative, before, after, external);
    // The note comes back to the replaced bytes (an undo, a restore) before the restart.
    await writeFile(path.join(vault, relative), before);
    const restarted = await server(root);
    let answer;
    try { answer = await status(restarted, p); } finally { await restarted.close(); }
    const kept = await stagesHolding(external);
    assert.equal(answer.body.refusal?.reasonCode, "displaced_version_kept", JSON.stringify(answer.body));
    assert.equal(answer.body.outcome, "conflict");
    assert.equal(kept.length, 1, "the displaced version keeps its staging name");
    assert.equal(answer.body.refusal?.keptFile, kept[0]);
    const judge = journalOf(root);
    try { assert.deepEqual(judge.restore(sha(external)), Buffer.from(external), "the displaced version is kept exactly"); } finally { judge.close(); }
    await rm(path.join(vault, kept[0]));
  });

  await check("Y7 a stop while the staging file is written, then a person's save (Z3): the receipt proves the note untouched by the plan, and the fragment is never a version of the note", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("y7");
    const relative = "Allowed/Y7.md", before = "Before Y7, the version on disk.\n", after = "After Y7, the sealed bytes of the plan.\n";
    const external = "A person saved Y7 after the stop.\n", fragment = Buffer.from(after).subarray(0, Buffer.byteLength(after) >> 1);
    let p;
    const stopping = await server(root, { OPTIMIKE_TEST_R3_CRASH: "during_stage_write" });
    try {
      let id;
      ({ planned: p, id } = await planned(stopping, relative, before, after));
      await apply(stopping, p, id).catch(() => undefined);
    } finally { await stopping.close(); }
    assert.equal((await stagesHolding(fragment)).length, 1, "the worker stopped while writing the staging file");
    await writeFile(path.join(vault, relative), external);
    const restarted = await server(root);
    let answer;
    try { answer = await status(restarted, p); } finally { await restarted.close(); }
    assert.notEqual(answer.body.outcome, "committed", JSON.stringify(answer.body));
    assert.equal(answer.body.refusal?.mutationMayHaveApplied, false, "no exchange ran, and the receipt proves it");
    assert.doesNotMatch(answer.body.refusal?.message ?? "", /can then be removed/u);
    assert.deepEqual(await stagesHolding(fragment), [], "the fragment leaves the vault on the save journal's proof");
    assert.deepEqual(await note(relative), Buffer.from(external), "the person's version stays in the note");
    assert.equal(exchangesAt(relative), 0);
    const judge = journalOf(root);
    try { assert.equal(judge.restore(sha(fragment)) ?? null, null, "the fragment is not a version of the note"); } finally { judge.close(); }
  });

  await check("Y4a a stop right after the exchange, then the save journal's copy of the replaced version damaged: the staging file stays until that copy is proven", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("y4a");
    const relative = "Allowed/Y4a.md", before = "Before Y4a, its only intact copy is the staging file.\n", after = "After Y4a.\n";
    const { p, id } = await stopAfterExchange(root, relative, before, after);
    assert.equal(await setKeptBytes(root, sha(before), "damaged\n"), 1);
    const damaged = await server(root);
    try {
      assert.equal((await status(damaged, p)).body.outcome, "outcome_unknown");
      const tried = await recover(damaged, p, id);
      assert.equal(tried.body.outcome, "outcome_unknown", JSON.stringify(tried.body));
    } finally { await damaged.close(); }
    assert.equal((await stagesHolding(before)).length, 1, "the staging file keeps the replaced version while its copy is not proven");
    assert.equal(await setKeptBytes(root, sha(before), before), 1);
    const repaired = await server(root);
    try {
      const answer = await status(repaired, p);
      assert.equal(answer.body.outcome, "committed", JSON.stringify(answer.body));
    } finally { await repaired.close(); }
    assert.deepEqual(await stagesHolding(before), [], "removed once the save journal proves its copy");
    assert.deepEqual(await note(relative), Buffer.from(after));
    assert.equal(exchangesAt(relative), 1);
  });

  await check("Y3n a stop right after the exchange, then a restart on another, empty save journal: the staging file stays until a save journal proves its copy", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("y3n"), empty = await newRoot("y3n-empty");
    const relative = "Allowed/Y3n.md", before = "Before Y3n.\n", after = "After Y3n.\n";
    const { p, id } = await stopAfterExchange(root, relative, before, after);
    const elsewhere = await server(empty);
    try {
      assert.equal((await status(elsewhere, p)).body.outcome, "outcome_unknown");
      const tried = await recover(elsewhere, p, id);
      assert.equal(tried.body.outcome, "outcome_unknown", JSON.stringify(tried.body));
    } finally { await elsewhere.close(); }
    assert.equal((await stagesHolding(before)).length, 1, "the staging file keeps the replaced version the empty save journal cannot prove");
    const back = await server(root);
    try {
      const answer = await status(back, p);
      assert.equal(answer.body.outcome, "committed", JSON.stringify(answer.body));
    } finally { await back.close(); }
    assert.deepEqual(await stagesHolding(before), [], "removed once the save journal proves its copy");
    assert.deepEqual(await note(relative), Buffer.from(after));
    assert.equal(exchangesAt(relative), 1);
  });

  await check("R-lease a refusal the worker answers after the execution lease's nominal expiry is recorded as that refusal", async () => {
    // Lowest layer, with a controlled clock: the real plan journal and apply; the answer stands in for the worker's.
    // No heartbeat runs between the start and the answer, as when synchronous work holds the event loop.
    const saved = { ...process.env };
    Object.assign(process.env, { OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault,
      OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: await newRoot("lease") });
    let applyHeadlessNoteReplace, ObsidianNoteReplaceJournal, BaseErrorCode, McpError;
    try {
      ({ applyHeadlessNoteReplace } = await import("../dist/services/operations/headlessNoteReplaceApply.js"));
      ({ ObsidianNoteReplaceJournal } = await import("../dist/services/operations/obsidianNoteReplaceJournal.js"));
      ({ BaseErrorCode, McpError } = await import("../dist/types-global/errors.js"));
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
      Object.assign(process.env, saved);
    }
    let now = Date.parse("2026-12-07T00:00:00.000Z");
    const journal = new ObsidianNoteReplaceJournal(path.join(scratch, "lease-plans.sqlite"),
      { now: () => now, executionLeaseMs: 1_000, executionSweepIntervalMs: 100 });
    try {
      const plan = journal.create({ idempotencyKey: "lease", requestDigest: sha("lease"), path: "Allowed/Lease.md",
        beforeSha256: sha("Before.\n"), afterSha256: sha("After.\n"), nextContent: "After.\n", bindingFingerprint: sha("vault") });
      const worker = {
        replacementCommand: async () => ({ command: { kind: "replace" } }),
        // The worker's row is reserved before the plan says applying; this stand-in keeps no journal.
        reserveReplacement: () => {},
        replaceNote: async () => {
          now += 2_000;
          throw new McpError(BaseErrorCode.FORBIDDEN, "Refused before any effect.",
            { reasonCode: "headless_replace_vault_unmarked", mutationMayHaveApplied: false, retryable: false });
        },
        replacementRow: () => undefined,
      };
      const answered = await applyHeadlessNoteReplace(journal, worker, plan);
      assert.equal(answered.status, "rejected", JSON.stringify(answered));
      assert.equal(answered.failure, "headless_replace_vault_unmarked");
    } finally { journal.close(); }
  });

  // Truth of a receipt once the exchange ran: never "rejected", never "did not change the note", never an invitation to
  // remove a kept file; the mutation stays possible unless committed.
  const neverSaysUntouched = (answer, label) => {
    if (answer.body?.outcome === undefined) {
      // An error envelope carries no outcome and no refusal: it must tell the same truth, as a receipt does, so the flag
      // must be present and true. Its message is not judged: the public envelope replaces it.
      assert.ok(answer.error, `${label}: neither a receipt nor an error envelope: ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body?.error?.details?.mutationMayHaveApplied, true, `${label}: ${JSON.stringify(answer.body)}`);
      return;
    }
    assert.notEqual(answer.body?.outcome, "rejected", `${label}: ${JSON.stringify(answer.body)}`);
    if (answer.body?.outcome === "committed") return;
    assert.equal(answer.body?.refusal?.mutationMayHaveApplied, true, `${label}: ${JSON.stringify(answer.body)}`);
    assert.doesNotMatch(answer.body.refusal.message, /did not change the note|never changed the note|can then be removed/u, label);
  };
  const keptName = planned => "Allowed/" + stagingNameOfPlan(operationId(planned));
  const { stagingNameOf: stagingNameOfPlan } = await import("../dist/services/operations/headlessReplacePublication.js");

  // Another writer saves a complete version that is a strict prefix of the sealed bytes, in the window, then the worker
  // stops right after the exchange (Codex example, then two appends). Content alone cannot tell it from a fragment.
  const appended = "# Q1\n\nLine one.\nLine two.\n";
  for (const [name, before, after, external] of [
    ["Z1", "Before Z1.\n", "# Heading\nMore text\n", "# Heading\n"],
    ["Q1b", appended, appended + "Line three, appended.\n", "# Q1\n\nLine one.\n"],
    ["Q1c", appended, appended + "Line three, appended.\n", appended + "Line three"],
  ]) {
    await check(`${name} a displaced version that is a strict prefix of the sealed bytes, then a stop right after the exchange: kept as a version, never a removable fragment`, async () => {
      if (linuxOnly()) return;
      const root = await newRoot(name.toLowerCase()), relative = `Allowed/${name}.md`;
      const { p } = await stopAfterExchange(root, relative, before, after, external);
      const restarted = await server(root);
      let answer;
      try { answer = await status(restarted, p); } finally { await restarted.close(); }
      assert.deepEqual(await note(relative), Buffer.from(after), "the note holds the sealed bytes");
      assert.equal(exchangesAt(relative), 1);
      assert.notEqual(answer.body.outcome, "committed", "a displaced version forbids committed");
      neverSaysUntouched(answer, name);
      assert.deepEqual(await readFile(path.join(vault, keptName(p))), Buffer.from(external), "the displaced version stays on disk");
      const judge = journalOf(root);
      try { assert.deepEqual(judge.restore(sha(external)), Buffer.from(external), "the save journal restores it"); } finally { judge.close(); }
      await rm(path.join(vault, keptName(p)));
    });
  }

  // The worker stops right after the exchange, then a person saves the note before the restart, in place (also Q10 of
  // the recheck: settled by the activation alone, then by recover) or by rename (another file under the note's name).
  // While the staging name holds the replaced version, it proves the exchange ran: changed_after_exchange. Once that
  // file is gone (removed by hand or by a sync client), nothing proves whether the exchange ran: replacement_effect_unproven.
  // Either way the receipt is a conflict whose mutation may have applied, and recovery never writes the note again.
  // Not asserted, on purpose (rule 6): whether the save journal captured the person's version. That capture depends on
  // the startup reconciliation, which reads a path only once it was written more than 2 s ago (RECENT_WRITE_MS,
  // publicationJournalTrial.ts), and no sleep or real-time delta orders it here.
  for (const [name, how, reason] of [["Z2", "in place", "changed_after_exchange"], ["Z2b", "by rename", "changed_after_exchange"],
    ["Z2c", "in place after its staging file was removed", "replacement_effect_unproven"]]) {
    await check(`${name} a stop right after the exchange, then a person saves the note ${how}: a ${reason} conflict, the note never written again`, async () => {
      if (linuxOnly()) return;
      const root = await newRoot(name.toLowerCase()), relative = `Allowed/${name}.md`;
      const before = `Before ${name}.\n`, after = `After ${name}, sealed.\n`, person = `Person ${name}, later.\n`;
      const { p, id } = await stopAfterExchange(root, relative, before, after);
      assert.deepEqual(await note(relative), Buffer.from(after), "the sealed bytes were published");
      assert.deepEqual(await stagesHolding(before), [keptName(p)], "the staging name holds the replaced version");
      if (reason === "replacement_effect_unproven") await rm(path.join(vault, keptName(p)));
      if (how === "by rename") { await writeFile(path.join(vault, "Allowed/editor.swap"), person); await rename(path.join(vault, "Allowed/editor.swap"), path.join(vault, relative)); }
      else await writeFile(path.join(vault, relative), person);
      const restarted = await server(root);
      try {
        const read = await status(restarted, p);
        neverSaysUntouched(read, name + " status");
        const settled = await recover(restarted, p, id);
        neverSaysUntouched(settled, name + " recover");
        for (const [label, answer] of [["status", read], ["recover", settled]]) {
          assert.equal(answer.body.outcome, "conflict", `${name} ${label}: ${JSON.stringify(answer.body)}`);
          assert.equal(answer.body.refusal?.reasonCode, reason, `${name} ${label}: ${JSON.stringify(answer.body)}`);
          assert.equal(answer.body.refusal?.mutationMayHaveApplied, true, `${name} ${label}`);
        }
      } finally { await restarted.close(); }
      assert.deepEqual(await note(relative), Buffer.from(person), "the person's version is intact, byte for byte");
      assert.equal(exchangesAt(relative), 1, "never written again");
      // Z2 and Z2b: the staging file left the vault only on the save journal's proof that its bytes (the replaced
      // version) are kept. Z2c removed it itself before the restart, so its absence proves nothing there.
      if (reason === "changed_after_exchange") {
        assert.deepEqual(await readdir(path.join(vault, "Allowed")).then(names => names.filter(item => item === path.basename(keptName(p)))), []);
      }
      const judge = journalOf(root);
      try {
        assert.deepEqual(judge.restore(sha(before)), Buffer.from(before), "the replaced version is restorable");
        assert.deepEqual(judge.restore(sha(after)), Buffer.from(after), "the sealed version is restorable");
      } finally { judge.close(); }
    });
  }

  await check("R-stage a stop while the staging file is written, then another file takes the staging name: it is never removed, and is offered as a version", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("r-stage");
    const relative = "Allowed/R-stage.md", before = "Before R-stage.\n", after = "After R-stage, the sealed bytes of the plan.\n";
    const other = "Another file under the staging name.\n";
    let p;
    const stopping = await server(root, { OPTIMIKE_TEST_R3_CRASH: "during_stage_write" });
    try {
      let id;
      ({ planned: p, id } = await planned(stopping, relative, before, after));
      await apply(stopping, p, id).catch(() => undefined);
    } finally { await stopping.close(); }
    await writeFile(path.join(vault, "Allowed/other.swap"), other);
    await rename(path.join(vault, "Allowed/other.swap"), path.join(vault, keptName(p)));
    const restarted = await server(root);
    let answer;
    try { answer = await status(restarted, p); } finally { await restarted.close(); }
    assert.deepEqual(await stagesHolding(other), [keptName(p)], "a file whose bytes are not part of the sealed ones stays");
    assert.equal(answer.body.refusal?.keptFile, keptName(p), JSON.stringify(answer.body));
    assert.notEqual(answer.body.outcome, "committed");
    assert.doesNotMatch(answer.body.refusal?.message ?? "", /can then be removed/u);
    assert.deepEqual(await note(relative), Buffer.from(before));
    assert.equal(exchangesAt(relative), 0);
    const judge = journalOf(root);
    try { assert.deepEqual(judge.restore(sha(other)), Buffer.from(other), "offered to the save journal as a possible version"); } finally { judge.close(); }
    await rm(path.join(vault, keptName(p)));
  });

  // A loss after committed is recorded by the reconciliation of this server's publications at the next note-replace
  // plan (after it) and apply (before its effect), never by an alerts read. The server's clock runs 60 s ahead
  // (clockFile), never by waiting: the vault writes of this case are past the reconciliation's 2 s write window when
  // the next event reads them, as in test-headless-note-create.mjs.
  await check("R-reconcile a replacement overwritten after committed opens its loss at the next note-replace plan, and at the next apply before its effect", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("reconcile");
    const clockFile = path.join(scratch, "advance-clock.mjs");
    await writeFile(clockFile, "const before=Date.now.bind(Date);Date.now=()=>before()+60000;\n");
    const ahead = { NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(clockFile).href].filter(Boolean).join(" ") };
    const alerts = async (instance, args = { state: "open", limit: 200 }) => (await call(instance, "obsidian_save_journal_alerts", args)).body;
    const lossesAt = (body, relative) => { assert.ok(Array.isArray(body.losses), JSON.stringify(body)); return body.losses.filter(loss => loss.path === relative); };
    const committed = async (instance, relative, before, after) => {
      const { planned: p, id } = await planned(instance, relative, before, after);
      assert.equal((await apply(instance, p, id)).body.outcome, "committed");
      return p;
    };
    const restorable = async (instance, loss, p, bytes) => {
      assert.equal(loss.report?.planId, operationId(p), JSON.stringify(loss));
      const restored = (await alerts(instance, { alertId: loss.alertId, includeBytes: true })).restored;
      assert.equal(restored?.verified, true, JSON.stringify(restored));
      assert.equal(restored.sha256, sha(bytes));
    };
    const lostAtPlan = "Allowed/R-reconcile-plan.md", lostAtApply = "Allowed/R-reconcile-apply.md", carrier = "Allowed/R-reconcile-carrier.md";
    const published = "Published, then overwritten.\n", publishedAtApply = "Published, then overwritten before an apply.\n";
    let applyLost;
    const first = await server(root, ahead);
    try {
      const planLost = await committed(first, lostAtPlan, "Before, plan.\n", published);
      await writeFile(path.join(vault, lostAtPlan), "Another device's version.\n");
      const read = await alerts(first);
      assert.deepEqual(lossesAt(read, lostAtPlan), [], "an alerts read alone records no loss");
      assert.equal(read.serverReconciliation?.last?.trigger, "obsidian_note_replace_apply", JSON.stringify(read.serverReconciliation));
      await planned(first, "Allowed/R-reconcile-next.md", "Before next.\n", "Next, planned only.\n");
      const afterPlan = await alerts(first);
      assert.equal(afterPlan.serverReconciliation?.last?.trigger, "obsidian_note_replace_plan", JSON.stringify(afterPlan.serverReconciliation));
      const [loss] = lossesAt(afterPlan, lostAtPlan);
      assert.ok(loss, "the next plan recorded the loss: " + JSON.stringify(afterPlan.losses));
      await restorable(first, loss, planLost, published);
      applyLost = await committed(first, lostAtApply, "Before, apply.\n", publishedAtApply);
    } finally { await first.close(); }
    // The carrier's worker stops right after its exchange and the server answers: that apply leaves its own
    // publication unconfirmed. Reconciled before the apply, never after it, that publication stays prepared.
    const stopping = await server(root, { ...ahead, OPTIMIKE_TEST_R3_CRASH: "after_exchange" });
    let c;
    try {
      let id;
      ({ planned: c, id } = await planned(stopping, carrier, "Before carrier.\n", "After carrier.\n"));
      await writeFile(path.join(vault, lostAtApply), "Another device's version, before an apply.\n");
      assert.deepEqual(lossesAt(await alerts(stopping), lostAtApply), [], "an alerts read alone records no loss");
      await freshReceipt();
      assert.equal((await apply(stopping, c, id)).body.outcome, "outcome_unknown");
      const afterApply = await alerts(stopping);
      assert.equal(afterApply.serverReconciliation?.last?.trigger, "obsidian_note_replace_apply", JSON.stringify(afterApply.serverReconciliation));
      const [loss] = lossesAt(afterApply, lostAtApply);
      assert.ok(loss, "the next apply recorded the loss: " + JSON.stringify(afterApply.losses));
      await restorable(stopping, loss, applyLost, publishedAtApply);
    } finally { await stopping.close(); }
    const judge = journalOf(root);
    try { assert.equal(judge.prepared(operationId(c))?.state, "prepared", "that apply did not reconcile its own effect"); }
    finally { judge.close(); }
    // Settled by the next server's activation, as in B5, never by a second write.
    const settled = await server(root, ahead);
    try { assert.equal((await status(settled, c)).body.outcome, "committed"); } finally { await settled.close(); }
    assert.deepEqual(await note(carrier), Buffer.from("After carrier.\n"));
    assert.equal(exchangesAt(carrier), 1);
  });

  await check("D1 the version displaced by an exchange opens a lasting loss as soon as the apply answers", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("d1");
    const relative = "Allowed/D1.md", before = "Before D1.\n", after = "After D1.\n", external = "A person saved D1.\r\nExactly é.";
    const instance = await server(root);
    let alertId;
    try {
      const { planned: p, id } = await planned(instance, relative, before, after);
      await writeFile(path.join(faults, "before-exchange"), external);
      const answer = await apply(instance, p, id);
      assert.equal(answer.body.refusal?.reasonCode, "displaced_version_kept", JSON.stringify(answer.body));
      const open = (await call(instance, "obsidian_save_journal_alerts", { state: "open", limit: 200 })).body;
      alertId = namesDisplaced(await displacedLossesOf(instance, open, relative), external);
      assert.equal((await status(instance, p)).body.outcome, "conflict");
      // The next replacement of the note journals it again: the same loss, still open, and no second one.
      await freshReceipt();
      const next = key("D1-next");
      const again = await plan(instance, relative, next, "After D1, again.\n", sha(after));
      assert.equal((await apply(instance, again.body, next)).body.outcome, "committed");
    } finally { await rm(path.join(faults, "before-exchange"), { force: true }); await instance.close(); }
    assert.equal(namesDisplaced(await displacedLosses(root, relative), external), alertId, "the same alert after a restart");
  });

  await check("D2 the same loss opens at recovery when the worker stopped right after the exchange, once", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("d2");
    const relative = "Allowed/D2.md", external = "A person saved D2.\n";
    await stopAfterExchange(root, relative, "Before D2.\n", "After D2.\n", external);
    const alertId = namesDisplaced(await displacedLosses(root, relative), external);
    assert.equal(namesDisplaced(await displacedLosses(root, relative), external), alertId, "the same alert after another restart");
  });

  await check("D3 no loss opens when the displaced bytes are the agent's own, or are back in the note at recovery", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("d3");
    const same = "Allowed/D3-same.md", back = "Allowed/D3-back.md", after = "After D3.\n", external = "A person saved D3.\n";
    const instance = await server(root);
    try {
      const { planned: p, id } = await planned(instance, same, "Before D3.\n", after);
      await writeFile(path.join(faults, "before-exchange"), after);
      await apply(instance, p, id);
      assert.equal(existsSync(path.join(faults, "before-exchange")), false, "the seam ran");
      assert.deepEqual(await note(same), Buffer.from(after));
    } finally { await rm(path.join(faults, "before-exchange"), { force: true }); await instance.close(); }
    await stopAfterExchange(root, back, "Before D3, back.\n", after, external);
    await writeFile(path.join(vault, back), external);
    assert.deepEqual(await displacedLosses(root, same), []);
    assert.deepEqual(await displacedLosses(root, back), []);
    const judge = journalOf(root);
    try { assert.deepEqual(judge.restore(sha(external)), Buffer.from(external), "that version is kept all the same"); } finally { judge.close(); }
  });

  await check("D4 the same bytes displaced again, in another note or in the same one once its alert is closed, open their own loss", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("d4");
    const one = "Allowed/D4-one.md", two = "Allowed/D4-two.md", external = "A person saved D4.\n";
    await stopAfterExchange(root, one, "Before D4.\n", "After D4.\n", external);
    const closing = namesDisplaced(await displacedLosses(root, one), external);
    await stopAfterExchange(root, two, "Before D4.\n", "After D4.\n", external);
    namesDisplaced(await displacedLosses(root, two), external);
    const store = openJournal({ root, vault, syncRoots: [] });
    try { store.resolveDisappearance(...closing.split(":").slice(1).map(Number), "ignored"); } finally { store.close(); }
    const { p } = await stopAfterExchange(root, one, "Before D4 again.\n", "After D4 again.\n", external);
    const reopened = namesDisplaced(await displacedLosses(root, one), external, p);
    assert.notEqual(reopened, closing, "a new loss, never the closed one");
  });

  await check("D5 one loss names the interrupted plan, whether its worker stopped before settling it or another plan settles it", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("d5");
    const own = "Allowed/D5.md", next = "Allowed/D5-next.md", external = "A person saved D5.\n";
    const instance = await server(root, { OPTIMIKE_TEST_R3_CRASH: "after_displaced_capture" });
    let p;
    try {
      const interrupted = await planned(instance, own, "Before D5.\n", "After D5.\n");
      p = interrupted.planned;
      await writeFile(path.join(faults, "before-exchange"), external);
      await apply(instance, p, interrupted.id).catch(() => undefined);
      assert.equal(existsSync(path.join(faults, "before-exchange")), false, "the seam ran");
      assert.equal(await pendingReservations(), 1, "the worker stopped before it settled the replacement");
      // The next plan settles it first, and stops at the same point.
      const following = await planned(instance, next, "Before D5.\n", "After D5, next.\n");
      await apply(instance, following.planned, following.id).catch(() => undefined);
      assert.deepEqual(await note(next), Buffer.from("Before D5.\n"));
    } finally { await rm(path.join(faults, "before-exchange"), { force: true }); await instance.close(); }
    namesDisplaced(await displacedLosses(root, own), external, p);
  });

  // The staging file is the only trace of a displaced version the save journal has not recorded. Taken away by someone
  // else, it leaves a note that holds the plan's version, exactly as this server's own removal does.
  const missingFile = async (instance, p, id, relative, after) => {
    const settled = await recover(instance, p, id);
    assert.equal(settled.body.outcome, "conflict", JSON.stringify(settled.body));
    assert.equal(settled.body.refusal?.reasonCode, "displaced_file_missing", JSON.stringify(settled.body));
    assert.equal(settled.body.refusal?.mutationMayHaveApplied, true);
    assert.equal(await pendingReservations(), 0, "nothing stays blocked");
    assert.deepEqual(await note(relative), Buffer.from(after), "the note is not written again");
    const next = await planned(instance, relative.replace(".md", "-next.md"), "Before.\n", "After.\n");
    assert.equal((await apply(instance, next.planned, next.id)).body.outcome, "committed", "replacements start again");
  };

  await check("D6 a staging file someone removed while its version waited for the save journal is never read as a committed replacement", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("d6");
    const relative = "Allowed/D6.md", after = "After D6.\n", external = "A person saved D6.\n";
    const instance = await server(root);
    try {
      const { planned: p, id } = await planned(instance, relative, "Before D6.\n", after);
      await writeFile(path.join(faults, "fail-capture"), "");
      await writeFile(path.join(faults, "before-exchange"), external);
      const answer = await apply(instance, p, id);
      assert.equal(answer.body.refusal?.reasonCode, "displaced_version_kept_on_disk", JSON.stringify(answer.body));
      await rm(path.join(vault, answer.body.refusal.keptFile));
      await rm(path.join(faults, "fail-capture"));
      await missingFile(instance, p, id, relative, after);
    } finally {
      await rm(path.join(faults, "fail-capture"), { force: true });
      await rm(path.join(faults, "before-exchange"), { force: true });
      await instance.close();
    }
    // The save journal lists the plan once its preparation is older than 15 minutes: the clock is advanced, not waited.
    const control = path.join(scratch, "clock-d6.json");
    await writeFile(control, JSON.stringify({ offset: 20 * 60_000 }));
    const later = await server(root, { OPTIMIKE_TEST_CLOCK_CONTROL: control,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + clockModule].filter(Boolean).join(" ") });
    try {
      const { publicationsToVerify } = (await call(later, "obsidian_save_journal_alerts", { state: "open", limit: 200 })).body;
      assert.equal(publicationsToVerify.filter(notice => notice.path === relative).length, 1, JSON.stringify(publicationsToVerify));
    } finally { await later.close(); }
  });

  await check("D7 a save journal lost for good: its replacement is settled once a person moves the kept file out of the vault", async () => {
    if (linuxOnly()) return;
    const relative = "Allowed/D7.md", after = "After D7.\n", external = "A person saved D7.\n";
    const { p, id } = await stopAfterExchange(await newRoot("d7-lost"), relative, "Before D7.\n", after, external);
    // An earlier recovery marked its removal, then found another version in the file: that mark must not outlive it.
    const db = await workerJournal(false);
    try { db.exec("INSERT INTO headless_file_staged SELECT operation_id || ':removing' FROM headless_file_reservations"); } finally { db.close(); }
    const instance = await server(await newRoot("d7-new"));
    try {
      const blocked = (await recover(instance, p, id)).body;
      assert.equal(blocked.outcome, "outcome_unknown", JSON.stringify(blocked));
      assert.equal(blocked.refusal?.reasonCode, "displaced_version_kept_on_disk", JSON.stringify(blocked));
      const kept = path.join(vault, blocked.refusal.keptFile), moved = path.join(scratch, "d7-kept.md");
      await copyFile(kept, moved);
      await rm(kept);
      await missingFile(instance, p, id, relative, after);
      assert.deepEqual(await readFile(moved), Buffer.from(external));
    } finally { await instance.close(); }
  });

  await check("D8 a stop right after a recovery removed the staging file itself still ends committed", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("d8"), relative = "Allowed/D8.md", before = "Before D8.\n", after = "After D8.\n";
    const { p } = await stopAfterExchange(root, relative, before, after);
    assert.equal((await stagesHolding(before)).length, 1);
    await (await server(root, { OPTIMIKE_TEST_R3_CRASH: "after_stage_removed" })).close();
    assert.deepEqual(await stagesHolding(before), [], "the recovery removed it");
    assert.equal(await pendingReservations(), 1, "and stopped before settling the replacement");
    const restarted = await server(root);
    try { assert.equal((await status(restarted, p)).body.outcome, "committed"); } finally { await restarted.close(); }
    assert.deepEqual(await note(relative), Buffer.from(after));
  });

  // What obsidian_save_journal_alerts says about the reconciliation must be what this server does now: replacements
  // reconcile only while they are published (option on, test vault marked, checked at each call). The marker of the
  // shared test vault is taken away for a moment and always put back; the cases run one after another.
  await check("R-reconcile-bound the alerts read names the replacement events only while replacements are published, and nothing reconciles otherwise", async () => {
    if (linuxOnly()) return;
    const marker = path.join(vault, ".optimike-headless-test-vault"), markerBytes = await readFile(marker);
    const replaceEvents = /obsidian_note_replace_plan.*obsidian_note_replace_apply/u;
    const describes = async instance =>
      (await instance.client.listTools()).tools.find(item => item.name === "obsidian_save_journal_alerts")?.description ?? "";
    const reconciliation = async instance => {
      const body = (await call(instance, "obsidian_save_journal_alerts", { state: "open", limit: 1 })).body;
      assert.ok(body.serverReconciliation, JSON.stringify(body));
      return body.serverReconciliation;
    };
    // A sealed plan of a note with known bytes; neither it nor the apply that follows may reconcile once unmarked.
    const planOne = async (instance, label) => {
      const relative = `Allowed/R-bound-${label}.md`, before = `Before ${label}.\n`;
      const { planned: p, id } = await planned(instance, relative, before, `After ${label}.\n`);
      return { relative, before, p, id };
    };
    try {
      // T3, not published: plans only (no apply family), then the option on in a vault with no marker. After a plan
      // the last reconciliation is the one it was before (the startup one, or none): no plan reconciles.
      for (const [label, overrides, unmark] of [
        ["plans only", { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: undefined, OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: undefined }, false],
        ["unmarked vault", {}, true],
      ]) {
        if (unmark) await rm(marker);
        const root = await newRoot("bound-" + label.replace(" ", "-"));
        journalOf(root).close(); // a server that runs no reconciliation creates no save journal: the read needs one
        const instance = await server(root, overrides);
        try {
          assert.doesNotMatch(await describes(instance), /obsidian_note_replace/u, `${label}: the description is main's`);
          const first = await reconciliation(instance);
          assert.doesNotMatch(first.bound, /obsidian_note_replace/u, `${label}: bound is main's`);
          await planOne(instance, "T3-" + label.replace(" ", "-"));
          const after = await reconciliation(instance);
          assert.notEqual(after.last?.trigger, "obsidian_note_replace_plan", `${label}: ${JSON.stringify(after)}`);
          assert.deepEqual(after.last, first.last, `${label}: a plan reconciled`);
        } finally { await writeFile(marker, markerBytes); await instance.close(); }
      }

      // T2, published: the description (fixed at registration) and `bound` both name the replacement events.
      const marked = await server(await newRoot("bound-marked"));
      try {
        assert.match(await describes(marked), replaceEvents, "published: the description names them");
        const published = await reconciliation(marked);
        assert.match(published.bound, replaceEvents, "published: bound names them");
        assert.equal(published.last?.trigger, "startup", JSON.stringify(published));
        // T1: the marker leaves while the server runs. `bound` follows the guard of the reconciliation, at each call.
        await rm(marker);
        const removed = await reconciliation(marked);
        assert.doesNotMatch(removed.bound, /obsidian_note_replace/u, "marker removed: bound no longer names them");
        assert.match(removed.bound, /obsidian_note_create_apply/u, "the creation events stay");
        const { relative, before, p, id } = await planOne(marked, "T1");
        const answer = await apply(marked, p, id);
        assert.equal(reasonOf(answer), "headless_replace_vault_unmarked", JSON.stringify(answer.body));
        await refusedBeforeEffect(answer, relative, before);
        assert.deepEqual(await reconciliation(marked), { ...removed }, "no plan or apply reconciled once unmarked");
        assert.equal((await reconciliation(marked)).last?.trigger, "startup");
        await writeFile(marker, markerBytes);
        assert.match((await reconciliation(marked)).bound, replaceEvents, "marker back: bound names them again");
      } finally { await writeFile(marker, markerBytes); await marked.close(); }
    } finally { await writeFile(marker, markerBytes); }
  });

  // A vault authorized by its identity in the server's configuration (OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY), without
  // the test vault marker. The marker is put back after each case.
  const vaultMarker = path.join(vault, ".optimike-headless-test-vault");
  const authorized = { OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY: vaultIdentity(vault) };
  const withoutMarker = async run => {
    await rm(vaultMarker, { force: true });
    try { return await run(); } finally { await writeFile(vaultMarker, vaultIdentity(vault) + "\n"); }
  };
  /** Every name and byte of a directory, links as their target: two equal snapshots mean nothing was written there. */
  const snapshot = async directory => {
    const found = {};
    for (const entry of (await readdir(directory, { recursive: true, withFileTypes: true }))) {
      const file = path.join(entry.parentPath, entry.name);
      found[path.relative(directory, file)] = entry.isFile() ? sha(await readFile(file)) : entry.isSymbolicLink() ? "link" : "directory";
    }
    return Object.fromEntries(Object.entries(found).sort(([a], [b]) => a < b ? -1 : 1));
  };
  /** The start is refused for this reason, before any change in the vault, naming neither the identity nor its path. */
  const refusesToStart = async (label, root, overrides, reason, directory = vault) => {
    const before = await snapshot(directory);
    const refused = startup(root, { ...authorized, ...overrides });
    assert.equal(refused.status, 1, `${label}: the server started\n${refused.output.slice(-1500)}`);
    assert.match(refused.output, new RegExp("\\b" + reason + ": \\S", "u"), label + "\n" + refused.output.slice(-1500));
    for (const secret of [vaultIdentity(directory), vault, directory]) assert.ok(!refused.output.includes(secret), label + ": the identity or the vault's path is shown");
    assert.deepEqual(await snapshot(directory), before, label + ": the vault changed");
  };

  await check("V1 an authorized identity, without the marker: the tools are published and the replacement commits; without it they are absent", async () => {
    if (linuxOnly()) return;
    await withoutMarker(async () => {
      const root = await newRoot("v1"), logs = path.join(repository, ".tmp", `note-replace-v1-${process.pid}`);
      await mkdir(logs, { recursive: true });
      const names = async overrides => {
        const instance = await server(root, overrides);
        try { return new Set((await instance.client.listTools()).tools.map(item => item.name)); } finally { await instance.close(); }
      };
      for (const empty of [undefined, "", "  "]) {
        const absent = await names({ OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY: empty });
        assert.ok(!absent.has("obsidian_note_replace_apply") && !absent.has("obsidian_note_replace_recover"), "without authorization the tools are absent");
      }
      const instance = await server(root, { ...authorized, MCP_LOG_LEVEL: "debug", LOGS_DIR: logs });
      try {
        const relative = "Allowed/V1.md", before = "Before V1.\n", after = "After V1.\n";
        const { planned: p, id } = await planned(instance, relative, before, after);
        const answer = await apply(instance, p, id);
        assert.equal(answer.body.outcome, "committed", JSON.stringify(answer.body) + "\n" + instance.diagnostics());
        assert.deepEqual(await note(relative), Buffer.from(after));
        assert.equal(exchangesAt(relative), 1);
        const judge = journalOf(root);
        try {
          assert.equal(judge.prepared(operationId(p))?.state, "published");
          assert.deepEqual(judge.restore(sha(before)), Buffer.from(before));
        } finally { judge.close(); }
      } finally { await instance.close(); }
      const written = await readdir(logs, { recursive: true, withFileTypes: true });
      assert.ok(written.some(entry => entry.isFile()), "the server logged at debug level");
      const texts = await Promise.all(written.filter(entry => entry.isFile()).map(entry => readFile(path.join(entry.parentPath, entry.name), "utf8")));
      for (const text of [instance.diagnostics(), ...texts]) assert.ok(!text.includes(vaultIdentity(vault)), "the logs show the identity");
      await rm(logs, { recursive: true, force: true });
      assert.ok(!instance.diagnostics().includes(vault), "stderr shows the vault's path");
      assert.deepEqual((await readdir(path.join(vault, "Allowed"))).filter(name => name.startsWith(".optimike-exchange-check-")), [], "the startup check left no file");
    });
  });

  await check("V2 the identity of another vault, of a copied vault or of a moved vault refuses to start, even next to a valid marker", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("v2");
    const other = path.join(scratch, "v2-other"), copy = path.join(scratch, "v2-copy"), moved = path.join(scratch, "v2-moved");
    await mkdir(path.join(other, "Allowed"), { recursive: true });
    await refusesToStart("another vault", root, { OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY: vaultIdentity(other) }, "headless_replace_vault_identity_mismatch");
    await cp(vault, copy, { recursive: true });
    await refusesToStart("a copy", root, { OBSIDIAN_VAULT: copy }, "headless_replace_vault_identity_mismatch", copy);
    const identity = vaultIdentity(copy);
    await rename(copy, moved);
    await refusesToStart("a moved vault", root, { OBSIDIAN_VAULT: moved, OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY: identity }, "headless_replace_vault_identity_mismatch", moved);
    const malformed = "not-an-identity-" + process.pid;
    const invalid = startup(root, { OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY: malformed });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.output, /headless_replace_vault_identity_invalid: /u);
    assert.ok(!invalid.output.includes(malformed), "the rejected value is not shown");
  });

  await check("V3 an identity that is no longer this vault's between plan and write refuses under the lock, without effect", async () => {
    if (linuxOnly()) return;
    await withoutMarker(async () => {
      // The worker's own answer, with the command that carries the identity: another one, none, then the right one.
      const root = await newRoot("v3"), relative = "Allowed/V3.md", before = Buffer.from("Before V3.\n"), bytes = Buffer.from("After V3.\n");
      await writeFile(path.join(vault, relative), before);
      await freshReceipt();
      const saved = { ...process.env };
      Object.assign(process.env, env(root));
      try {
        const { createFilesystemWriteAuthority } = await import("../dist/services/operations/headlessWriteAuthority.js");
        const { HeadlessMarkdownPlanner } = await import("../dist/services/operations/headlessMarkdownPlanner.js");
        const { readHeadlessSyncWriteVerdict } = await import("../dist/services/upstreamSyncReceipt.js");
        const planner = new HeadlessMarkdownPlanner(createFilesystemWriteAuthority(vault, path.join(scratch, "v3-state")));
        const { state: _state, ...sealed } = (await readHeadlessSyncWriteVerdict(vault, receipt, 180)).receipt;
        const attempt = (label, identity) => planner.replaceNote(planner.reserveReplacement({ kind: "replace", operationId: sha("v3-" + label),
          relativePath: relative, expectedBefore: sha(before), bytes,
          publication: { journal: { planId: "v3-" + label, journalRoot: root, journalModule: path.join(plugin, "store.cjs"), ...(identity ? { vaultIdentity: identity } : {}) },
            sync: { file: receipt, maximumAge: 180, sealed } } }));
        for (const [label, identity] of [["none", undefined], ["other", sha("another vault")]]) {
          await assert.rejects(attempt(label, identity), error => {
            assert.equal(error.details?.reasonCode, "headless_replace_vault_unmarked", label + " " + error.message);
            assert.equal(error.details.mutationMayHaveApplied, false);
            return true;
          });
          assert.deepEqual(await note(relative), before, label);
        }
        assert.equal(exchangesAt(relative), 0);
        // The same command with this vault's identity is the one that writes.
        assert.equal((await attempt("right", vaultIdentity(vault))).phase, "committed");
        assert.deepEqual(await note(relative), bytes);
      } finally {
        for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
        Object.assign(process.env, saved);
      }

      // The same directory name, another directory: the running server's plan never writes there.
      const instance = await server(root, authorized), aside = path.join(scratch, "v3-aside"), swapped = "Allowed/V3-swapped.md";
      try {
        const { planned: p, id } = await planned(instance, swapped, "Before V3 swapped.\n", "After V3 swapped.\n");
        await rename(vault, aside);
        try {
          await cp(aside, vault, { recursive: true });
          const untouched = await snapshot(vault);
          const answer = await apply(instance, p, id);
          assert.notEqual(answer.body?.outcome, "committed", JSON.stringify(answer.body));
          assert.deepEqual(await snapshot(vault), untouched, "the replaced directory was written");
          assert.equal(exchangesAt(swapped), 0);
        } finally { await rm(vault, { recursive: true, force: true }); await rename(aside, vault); }
      } finally { await instance.close(); }
    });
  });

  await check("V4 each guarantee removed, one at a time, refuses to start with its own reason; a stale Sync receipt or a saturated save journal refuses the write only", async () => {
    if (linuxOnly()) return;
    await withoutMarker(async () => {
      const root = await newRoot("v4"), file = path.join(scratch, "v4-not-a-directory");
      await writeFile(file, "");
      const saturated = await saturatedRoot("v4-saturated");
      await refusesToStart("no exchange", root, { OPTIMIKE_TEST_HEADLESS_NO_EXCHANGE: "1" }, "headless_atomic_exchange_unavailable");
      await refusesToStart("a filesystem that refuses the exchange", root, { OPTIMIKE_TEST_HEADLESS_EXCHANGE_ERRNO: "EINVAL" }, "headless_atomic_exchange_unavailable");
      await refusesToStart("no save journal", undefined, {}, "headless_replace_save_journal_unset");
      await refusesToStart("a save journal that cannot open", file, {}, "headless_replace_save_journal_unavailable");
      await refusesToStart("a save journal inside the vault", path.join(vault, "journal-in-vault"), {}, "headless_replace_save_journal_unavailable");
      for (const name of ["OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES", "OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS"]) {
        await refusesToStart("no directory in " + name, root, { [name]: "" }, "headless_replace_directories_unset");
      }
      for (const name of ["OBSIDIAN_SYNC_HEARTBEAT_FILE", "OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS"]) {
        await refusesToStart("no " + name, root, { [name]: undefined }, "headless_replace_sync_receipt_unset");
      }
      const full = await server(saturated, authorized);
      try {
        const relative = "Allowed/V4-saturated.md", before = "Before V4 saturated.\n";
        const { planned: p, id } = await planned(full, relative, before, "After V4 saturated.\n");
        const answer = await apply(full, p, id);
        assert.equal(reasonOf(answer), "save_journal_prepare_refused", JSON.stringify(answer.body));
        await refusedBeforeEffect(answer, relative, before, saturated, operationId(p));
        assert.ok((await full.client.listTools()).tools.some(item => item.name === "obsidian_save_journal_alerts"), "the alerts stay readable");
      } finally { await full.close(); }
      // The exchange is checked where a replacement would run: a directory whose accents the disk encodes another way, and
      // the nearest parent of one that does not exist yet. Only a change there moves the directory's own mtime.
      const accented = path.join(vault, "Agents-e\u0301te\u0301");
      await mkdir(accented);
      try {
        for (const allowed of ["Agents-\u00e9t\u00e9", "Agents-\u00e9t\u00e9/Later/Deeper"]) {
          const [was, wasRoot] = await Promise.all([accented, vault].map(directory => stat(directory, { bigint: true })));
          const started = startup(root, { ...authorized, OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: allowed, OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: allowed });
          assert.equal(started.status, 0, allowed + "\n" + started.output.slice(-1500));
          assert.notEqual((await stat(accented, { bigint: true })).mtimeNs, was.mtimeNs, allowed + ": checked in that directory");
          assert.equal((await stat(vault, { bigint: true })).mtimeNs, wasRoot.mtimeNs, allowed + ": not at the root");
          assert.deepEqual(await readdir(accented), [], allowed + ": the check left no file");
        }
      } finally { await rm(accented, { recursive: true, force: true }); }
      const instance = await server(root, authorized);
      try {
        const relative = "Allowed/V4.md", before = "Before V4.\n";
        const { planned: p, id } = await planned(instance, relative, before, "After V4.\n");
        const stale = JSON.parse(await readFile(receipt, "utf8")), old = new Date(Date.now() - 3_600_000).toISOString();
        await writeFile(receipt, JSON.stringify({ ...stale, heartbeatAt: old, lastSuccessfulPull: { startedAt: old, completedAt: old } }));
        const restarted = startup(root, authorized);
        assert.equal(restarted.status, 0, "a stale receipt does not block the start\n" + restarted.output.slice(-1500));
        const answer = await apply(instance, p, id);
        assert.notEqual(answer.body?.outcome, "committed", JSON.stringify(answer.body));
        assert.deepEqual(await note(relative), Buffer.from(before));
        assert.equal(exchangesAt(relative), 0);
      } finally { await freshReceipt(); await instance.close(); }
    });
  });

  await check("V5 an authorized vault still refuses a note outside the directories or behind a link, and its startup check never follows one", async () => {
    if (linuxOnly()) return;
    await withoutMarker(async () => {
      const root = await newRoot("v5"), outside = path.join(scratch, "v5-outside");
      const links = [path.join(vault, "Allowed", "V5-link.md"), path.join(vault, "Allowed", "V5-dir"), path.join(vault, "V5-linked")];
      await mkdir(outside, { recursive: true });
      await mkdir(path.join(vault, "Elsewhere"), { recursive: true });
      const target = path.join(outside, "Note.md"), text = "Outside V5.\n";
      await writeFile(target, text);
      await writeFile(path.join(vault, "Elsewhere", "Note.md"), text);
      await symlink(target, links[0]);
      await symlink(outside, links[1]);
      await symlink(outside, links[2]);
      const { mtimeNs } = await stat(outside, { bigint: true });
      const instance = await server(root, { ...authorized, OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed,V5-linked",
        OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed,V5-linked" });
      try {
        await freshReceipt();
        for (const relative of ["Elsewhere/Note.md", "Allowed/V5-link.md", "Allowed/V5-dir/Note.md", "V5-linked/Note.md"]) {
          const answer = await plan(instance, relative, key("v5"), "Changed V5.\n", sha(text));
          assert.equal(answer.body?.planRef, undefined, relative + " " + JSON.stringify(answer.body));
        }
        assert.equal(await readFile(target, "utf8"), text);
        assert.equal(await readFile(path.join(vault, "Elsewhere", "Note.md"), "utf8"), text);
        assert.equal((await stat(outside, { bigint: true })).mtimeNs, mtimeNs, "nothing was created behind a link");
      } finally {
        await instance.close();
        for (const link of links) await rm(link, { force: true });
        await rm(path.join(vault, "Elsewhere"), { recursive: true, force: true });
      }
    });
  });

  for (const [way, stopped, external] of [["setting", authorized, undefined], ["setting", authorized, "A person saved V6.\n"], ["marker", {}, undefined]]) {
    await check(`V6 the ${way} removed while a replacement is interrupted${external ? " with a person's version aside" : ""}: the next starts write nothing and say so; restored, it settles without a second write`, async () => {
      if (linuxOnly()) return;
      const label = way + (external ? "-external" : ""), root = await newRoot("v6-" + label);
      const relative = `Allowed/V6-${label}.md`, before = `Before V6 ${label}.\n`, after = `After V6 ${label}.\n`;
      const interrupted = () => stopAfterExchange(root, relative, before, after, external, stopped);
      const { p } = way === "setting" ? await withoutMarker(interrupted) : await interrupted();
      await withoutMarker(async () => {
        const left = await snapshot(vault);
        for (const [step, overrides] of [["the authorization removed", {}], ["note-replace also out of the apply list", { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "" }],
          ["the apply directories emptied too", { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "", OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "" }]]) {
          const started = startup(root, overrides);
          assert.equal(started.status, 0, step + "\n" + started.output.slice(-1500));
          assert.match(started.output, /headless_replace_unsettled: /u, step + "\n" + started.output.slice(-1500));
          assert.ok(started.output.includes(keptName(p)), step + ": the file aside is named");
          assert.ok(!started.output.includes(vaultIdentity(vault)) && !started.output.includes(vault), step + ": the identity or the vault's path is shown");
          assert.deepEqual(await snapshot(vault), left, step + ": the vault changed");
          assert.equal(await pendingReservations(), 1, step + ": the replacement stays to settle");
          const judge = journalOf(root);
          try { for (const text of [before, after]) assert.deepEqual(judge.restore(sha(text)), Buffer.from(text), step); } finally { judge.close(); }
        }
        const restored = await server(root, authorized);
        try {
          const answer = await status(restored, p);
          assert.equal(answer.body.outcome, external ? "conflict" : "committed", JSON.stringify(answer.body));
          assert.deepEqual(await note(relative), Buffer.from(after));
          assert.equal(exchangesAt(relative), 1, "never written again");
          assert.equal(await pendingReservations(), 0);
        } finally { await restored.close(); }
        for (const name of external ? await stagesHolding(external) : []) await rm(path.join(vault, name));
      });
    });
  }

  await check("V7 a person's version displaced, refused by the save journal for a passing error, then a stop: the authorized server starts, records it and says how to go on", async () => {
    if (linuxOnly()) return;
    await withoutMarker(async () => {
      const root = await newRoot("v7"), relative = "Allowed/V7.md", after = "After V7.\n", external = "A person saved V7.\n";
      const { p } = await stopAfterExchange(root, relative, "Before V7.\n", after, external, authorized);
      // What the worker does with the displaced version, refused once by a full disk: a cause only that capture lifts.
      const journal = openJournal({ root, vault, syncRoots: [] });
      await refusedOnce(journal, () => journal.recordDisplacement({ planId: operationId(p), path: relative, bytes: Buffer.from(external), published: Buffer.from(after) }));
      const next = "Allowed/V7-next.md", before = "Before V7 next.\n", instance = await server(root, authorized);
      try {
        const answer = await status(instance, p);
        assert.equal(answer.body.outcome, "conflict", JSON.stringify(answer.body) + "\n" + instance.diagnostics());
        assert.equal(answer.body.refusal?.reasonCode, "displaced_version_kept");
        assert.equal(await pendingReservations(), 0, "the interrupted replacement is settled");
        const alerts = (await call(instance, "obsidian_save_journal_alerts", { state: "open", limit: 200 })).body;
        const displaced = { ...alerts, losses: alerts.losses.filter(loss => loss.reasonCode === "displaced-by-agent-write") };
        namesDisplaced(await displacedLossesOf(instance, displaced, relative), external, p);
        assert.equal(alerts.losses.filter(loss => loss.path === relative).length, 2, "with the refused capture: " + JSON.stringify(alerts.losses));
        // The refused-capture alert is still open: the journal stays saturated and no note is replaced.
        const { planned: refused, id } = await planned(instance, next, before, "After V7 next.\n");
        const blocked = await apply(instance, refused, id);
        assert.equal(reasonOf(blocked), "save_journal_prepare_refused", JSON.stringify(blocked.body));
        await refusedBeforeEffect(blocked, next, before, root, operationId(refused));
        // A person closes that alert (what resolve.cjs ignore does): replacements work again, without a restart.
        const person = openJournal({ root, vault, syncRoots: [] });
        try {
          for (let notice = 1; notice <= 5; notice++) person.resolveDisappearance(0, -notice, "ignored");
          assert.equal(person.capacityStatus().saturated, false, JSON.stringify(person.capacityStatus()));
        } finally { person.close(); }
        const again = await planned(instance, next, before, "After V7 next.\n");
        assert.equal((await apply(instance, again.planned, again.id)).body.outcome, "committed");
      } finally { await instance.close(); }
      assert.equal(exchangesAt(relative), 1, "never written again");
      for (const name of await stagesHolding(external)) await rm(path.join(vault, name));
    });
  });

  // Last: it erases the worker's journal of this vault.
  await check("Z4 a stop right after the exchange, then the worker's journal is lost (plan journal kept): every answer stays uncertain, nothing is written again", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("z4"), relative = "Allowed/Z4.md", before = "Before Z4.\n", after = "After Z4, sealed.\n";
    const { p, id } = await stopAfterExchange(root, relative, before, after);
    const binding = vaultIdentity(vault);
    const lost = (await readdir(state, { recursive: true })).filter(name => path.basename(name) === binding + ".sqlite" || name.includes(path.join("recovery", binding)));
    assert.ok(lost.length > 0, "the worker's journal was found");
    for (const name of lost) await rm(path.join(state, name), { recursive: true, force: true });
    const restarted = await server(root);
    try {
      for (const [label, answer] of [["status", await status(restarted, p)], ["recover", await recover(restarted, p, id)],
        ["apply", await apply(restarted, p, id)], ["status again", await status(restarted, p)]]) {
        assert.notEqual(answer.body?.outcome, "committed", label);
        neverSaysUntouched(answer, "Z4 " + label);
      }
    } finally { await restarted.close(); }
    assert.deepEqual(await note(relative), Buffer.from(after), "the note holds the sealed bytes, written once");
    assert.equal(exchangesAt(relative), 1, "never written again");
    assert.deepEqual(await stagesHolding(before), [keptName(p)], "the replaced version stays under the staging name");
  });
} finally {
  await rm(scratch, { recursive: true, force: true });
}

const failed = outcomes.filter(outcome => !outcome.ok).length;
const skipped = outcomes.filter(outcome => outcome.ok && outcome.skipped).length;
console.log(`${outcomes.length - failed - skipped} passed, ${skipped} skipped, ${failed} failed`);
