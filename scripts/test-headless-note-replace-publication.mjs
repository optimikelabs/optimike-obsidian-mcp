import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
  MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS: "1000",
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
    close: () => { reader.close(); journal.close(); },
  };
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

  await check("B2 a stop after the save journal preparation leaves the note intact, both copies restorable, and the same apply resumes with one effect", async () => {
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
      const answer = await apply(resumed, p, id);
      assert.equal(answer.body.outcome, "committed", JSON.stringify(answer.body));
      assert.deepEqual(await note(relative), Buffer.from(after));
      assert.equal(exchangesAt(relative), 1);
    } finally { await resumed.close(); }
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
    for (const [point, relative] of [["after_exchange", "Allowed/B5-exchange.md"], ["after_publication", "Allowed/B5-confirm.md"]]) {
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
    const again = await server(root);
    await again.close();
    const judge = journalOf(root);
    try {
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
    const saturated = await newRoot("b9-saturated");
    {
      const { DatabaseSync } = await import("node:sqlite");
      const journal = openJournal({ root: saturated, vault, syncRoots: [] });
      const exec = DatabaseSync.prototype.exec;
      try {
        DatabaseSync.prototype.exec = function (sql) {
          if (sql === "BEGIN IMMEDIATE") { DatabaseSync.prototype.exec = exec; throw Object.assign(new Error("database or disk is full"), { errcode: 13 }); }
          return exec.call(this, sql);
        };
        assert.throws(() => journal.append({ path: "Big.md", event: "create", origin: "editor-save", bytes: Buffer.from("y".repeat(60_000)), observedMs: Date.now() }),
          { code: "JOURNAL_CAPACITY" });
      } finally { DatabaseSync.prototype.exec = exec; journal.close(); }
    }
    const inVault = path.join(vault, "journal-in-vault");
    await mkdir(inVault, { recursive: true });
    for (const [label, root, reason] of [["absent", undefined, "save_journal_required"], ["saturated", saturated, "save_journal_prepare_refused"],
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

  await check("R-surface only note-replace is published: no recover, patch, delete or move tool; without the option no apply", async () => {
    const instance = await server(await newRoot("surface"));
    try {
      const names = new Set((await instance.client.listTools()).tools.map(item => item.name));
      assert.ok(names.has("obsidian_note_replace_apply"));
      for (const name of ["obsidian_note_replace_recover", "obsidian_text_patch_apply", "obsidian_frontmatter_patch_apply",
        "obsidian_note_delete_apply", "obsidian_note_move_apply"]) assert.ok(!names.has(name), name);
    } finally { await instance.close(); }
    const off = await server(undefined, { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: undefined, OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: undefined });
    try {
      const names = new Set((await off.client.listTools()).tools.map(item => item.name));
      assert.ok(names.has("obsidian_note_replace_plan") && !names.has("obsidian_note_replace_apply"));
    } finally { await off.close(); }
  });
} finally {
  await rm(scratch, { recursive: true, force: true });
}

const failed = outcomes.filter(outcome => !outcome.ok).length;
const skipped = outcomes.filter(outcome => outcome.ok && outcome.skipped).length;
console.log(`${outcomes.length - failed - skipped} passed, ${skipped} skipped, ${failed} failed`);
