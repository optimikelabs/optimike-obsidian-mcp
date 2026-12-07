import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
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
/** The worker's pending reservations (R2), read only. */
async function pendingReservations() {
  const file = (await readdir(state, { recursive: true })).find(name => path.basename(name) === vaultIdentity(vault) + ".sqlite");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(state, file), { readOnly: true });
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
async function stopAfterExchange(root, relative, before, after, external) {
  const stopping = await server(root, { OPTIMIKE_TEST_R3_CRASH: "after_exchange" });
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


  // ---------------------------------------------------------------------------------------------------------
  // Temoins Z (explorateur structurel, tete be5b2a77). Chaque cas n'affirme que la VERITE attendue d'un recu
  // (invariants 1 a 4), jamais une raison choisie par une implementation : il doit pouvoir echouer sur la tete
  // quand le recu ment, et reussir quelle que soit la voie de correction.
  const kept = planned => "Allowed/" + stagingNameOfPlan(operationId(planned));
  const { stagingNameOf: stagingNameOfPlan } = await import("../dist/services/operations/headlessReplacePublication.js");
  const show = (label, answer) => console.log(`  ${label}: outcome=${answer.body?.outcome} reason=${reasonOf(answer)} mayHaveApplied=${answer.body?.refusal?.mutationMayHaveApplied} keptFile=${answer.body?.refusal?.keptFile ?? "-"}\n    message=${JSON.stringify(answer.body?.refusal?.message ?? null)}`);
  /** The truth of a receipt after an exchange ran: it never says the note was untouched. */
  const neverSaysUntouched = (answer, label) => {
    const refusal = answer.body?.refusal;
    assert.notEqual(answer.body?.outcome, "rejected", `${label}: the exchange ran, the plan cannot be "rejected"`);
    if (answer.body?.outcome !== "committed") {
      assert.ok(refusal, `${label}: a non-committed receipt explains itself`);
      assert.equal(refusal.mutationMayHaveApplied, true, `${label}: the exchange ran, mutationMayHaveApplied must be true`);
      assert.doesNotMatch(refusal.message, /did not change the note|never changed the note|can then be removed/u, `${label}: the message says the note was untouched`);
    }
  };
  const restart = async root => { const instance = await server(root); return instance; };

  await check("Z1 a displaced version that is a strict prefix of the sealed bytes, then a stop right after the exchange: kept as a version, never a removable fragment", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("z1"), relative = "Allowed/Z1.md";
    const before = "Before Z1.\n", after = "# Heading\nMore text\n", external = "# Heading\n";
    const { p, id } = await stopAfterExchange(root, relative, before, after, external);
    assert.equal(exchangesAt(relative), 1, "the exchange ran");
    const again = await restart(root);
    try {
      const settled = await recover(again, p, id).catch(() => undefined);
      const read = await status(again, p);
      show("Z1 status", read);
      assert.deepEqual(await note(relative), Buffer.from(after), "the note holds the sealed bytes");
      neverSaysUntouched(read, "Z1");
      assert.notEqual(read.body.outcome, "committed", "a displaced version forbids committed");
      assert.deepEqual(await readFile(path.join(vault, kept(p))), Buffer.from(external), "the displaced version is still on disk");
      const judge = journalOf(root);
      try { assert.deepEqual(judge.restore(sha(external)), Buffer.from(external), "the save journal restores the displaced version"); } finally { judge.close(); }
    } finally { await again.close(); }
  });

  await check("Z1b the replaced version is an exact prefix of the sealed bytes: a stop while staging (the fragment equals it), then a stop after the exchange, are both told apart", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("z1b");
    const after = "0123456789abcdef0123456789ABCDEF", before = after.slice(0, after.length >> 1);
    // (i) stop while the staging file holds exactly the first half, which is the replaced version, byte for byte.
    const first = "Allowed/Z1b-i.md";
    const stopping = await server(root, { OPTIMIKE_TEST_R3_CRASH: "during_stage_write" });
    let p, id;
    try { ({ planned: p, id } = await planned(stopping, first, before, after)); await apply(stopping, p, id).catch(() => undefined); } finally { await stopping.close(); }
    assert.equal(exchangesAt(first), 0, "no exchange ran");
    let again = await restart(root);
    try {
      await recover(again, p, id).catch(() => undefined);
      const read = await status(again, p);
      show("Z1b-i status", read);
      assert.deepEqual(await note(first), Buffer.from(before), "the note was never changed");
      assert.notEqual(read.body.outcome, "committed");
      assert.notEqual(read.body.refusal?.mutationMayHaveApplied, true, "no exchange ran: provably untouched");
    } finally { await again.close(); }
    // (ii) stop right after the exchange: the staging name holds the replaced version, a prefix of the sealed bytes.
    const second = "Allowed/Z1b-ii.md";
    const two = await stopAfterExchange(root, second, before, after, undefined);
    again = await restart(root);
    try {
      await recover(again, two.p, two.id).catch(() => undefined);
      const read = await status(again, two.p);
      show("Z1b-ii status", read);
      assert.deepEqual(await note(second), Buffer.from(after));
      assert.equal(read.body.outcome, "committed", JSON.stringify(read.body));
      const judge = journalOf(root);
      try { assert.deepEqual(judge.restore(sha(before)), Buffer.from(before), "the replaced version is restorable"); } finally { judge.close(); }
    } finally { await again.close(); }
  });

  for (const [name, how] of [["Z2", "in place"], ["Z2b", "by rename"]]) {
    await check(`${name} a stop right after the exchange, then a person saves the note ${how} before recovery: the receipt never says the note was untouched`, async () => {
      if (linuxOnly()) return;
      const root = await newRoot(name.toLowerCase()), relative = `Allowed/${name}.md`;
      const before = `Before ${name}.\n`, after = `After ${name}, sealed.\n`, person = `Person ${name}, later.\n`;
      const { p, id } = await stopAfterExchange(root, relative, before, after, undefined);
      assert.equal(exchangesAt(relative), 1, "the exchange ran");
      assert.deepEqual(await note(relative), Buffer.from(after), "the sealed bytes were published");
      if (how === "in place") await writeFile(path.join(vault, relative), person);
      else { const { rename } = await import("node:fs/promises"); await writeFile(path.join(vault, "Allowed/editor.swap"), person); await rename(path.join(vault, "Allowed/editor.swap"), path.join(vault, relative)); }
      const again = await restart(root);
      try {
        await recover(again, p, id).catch(() => undefined);
        const read = await status(again, p);
        show(`${name} status`, read);
        assert.deepEqual(await note(relative), Buffer.from(person), "the person's version is intact");
        assert.notEqual(read.body.outcome, "committed");
        neverSaysUntouched(read, name);
        const judge = journalOf(root);
        try { assert.deepEqual(judge.restore(sha(before)), Buffer.from(before), "the replaced version is restorable"); } finally { judge.close(); }
      } finally { await again.close(); }
    });
  }

  await check("Z3 a stop while the staging file is written, then a person saves the note: no exchange ran, the receipt may say so, and the fragment is never a version of the note", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("z3"), relative = "Allowed/Z3.md";
    const before = "Before Z3.\n", after = "After Z3, the sealed bytes of this plan.\n", person = "Person Z3.\n";
    const stopping = await server(root, { OPTIMIKE_TEST_R3_CRASH: "during_stage_write" });
    let p, id;
    try { ({ planned: p, id } = await planned(stopping, relative, before, after)); await apply(stopping, p, id).catch(() => undefined); } finally { await stopping.close(); }
    assert.equal(exchangesAt(relative), 0, "no exchange ran");
    const fragment = Buffer.from(after).subarray(0, Buffer.byteLength(after) >> 1);
    await writeFile(path.join(vault, relative), person);
    const again = await restart(root);
    try {
      await recover(again, p, id).catch(() => undefined);
      const read = await status(again, p);
      show("Z3 status", read);
      assert.deepEqual(await note(relative), Buffer.from(person));
      assert.notEqual(read.body.outcome, "committed");
      // Discriminating power: a mechanism that proves "no exchange" answers false here; one that cannot must answer true.
      console.log(`  Z3 discrimination: mutationMayHaveApplied=${read.body.refusal?.mutationMayHaveApplied} (false = proven untouched, true = kept uncertain)`);
      const judge = journalOf(root);
      try { assert.ok(!judge.restore(sha(fragment)), "the fragment is not recorded as a version of the note"); } finally { judge.close(); }
    } finally { await again.close(); }
  });

  await check("Z4 a stop right after the exchange, then the worker's journal is lost (plan journal kept): no receipt says the note was untouched", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("z4"), relative = "Allowed/Z4.md";
    const before = "Before Z4.\n", after = "After Z4, sealed.\n";
    const { p, id } = await stopAfterExchange(root, relative, before, after, undefined);
    assert.equal(exchangesAt(relative), 1, "the exchange ran");
    const binding = vaultIdentity(vault);
    const lost = (await readdir(state, { recursive: true })).filter(name => path.basename(name) === binding + ".sqlite" || name.includes(path.join("recovery", binding)));
    assert.ok(lost.length > 0, "the worker's journal was found");
    for (const name of lost) await rm(path.join(state, name), { recursive: true, force: true });
    const again = await restart(root);
    try {
      const first = await status(again, p); show("Z4 status", first);
      const recovered = await recover(again, p, id).catch(error => ({ body: { error: String(error) } })); show("Z4 recover", recovered);
      const applied = await apply(again, p, id).catch(error => ({ body: { error: String(error) } })); show("Z4 apply again", applied);
      const last = await status(again, p); show("Z4 last status", last);
      assert.deepEqual(await note(relative), Buffer.from(after), "the note holds the sealed bytes, written once");
      assert.equal(exchangesAt(relative), 1, "never written again");
      for (const [label, answer] of [["status", first], ["recover", recovered], ["apply", applied], ["last", last]]) {
        if (answer.body?.outcome === "rejected" || answer.body?.outcome === "conflict") neverSaysUntouched(answer, "Z4 " + label);
      }
      assert.deepEqual(await stagesHolding(before), [kept(p)], "the replaced version is still on disk under the staging name");
    } finally { await again.close(); }
  });

  await check("Z6 a stop while the staging file is written, nothing else: the note is untouched and the receipt says so with proof", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("z6"), relative = "Allowed/Z6.md";
    const before = "Before Z6.\n", after = "After Z6, the sealed bytes of this plan.\n";
    const stopping = await server(root, { OPTIMIKE_TEST_R3_CRASH: "during_stage_write" });
    let p, id;
    try { ({ planned: p, id } = await planned(stopping, relative, before, after)); await apply(stopping, p, id).catch(() => undefined); } finally { await stopping.close(); }
    const again = await restart(root);
    try {
      await recover(again, p, id).catch(() => undefined);
      const read = await status(again, p);
      show("Z6 status", read);
      assert.deepEqual(await note(relative), Buffer.from(before));
      assert.equal(exchangesAt(relative), 0);
      assert.equal(read.body.outcome, "rejected", JSON.stringify(read.body));
      assert.notEqual(read.body.refusal?.mutationMayHaveApplied, true);
      console.log(`  Z6 staging file left on disk: ${existsSync(path.join(vault, kept(p)))}`);
    } finally { await again.close(); }
  });

  await check("Z7 a displaced version equal to the sealed bytes (a complete, ambiguous version), then a stop right after the exchange: nothing lost, nothing untrue", async () => {
    if (linuxOnly()) return;
    const root = await newRoot("z7"), relative = "Allowed/Z7.md";
    const before = "Before Z7.\n", after = "After Z7, sealed.\n";
    const { p, id } = await stopAfterExchange(root, relative, before, after, after);
    const again = await restart(root);
    try {
      await recover(again, p, id).catch(() => undefined);
      const read = await status(again, p);
      show("Z7 status", read);
      assert.deepEqual(await note(relative), Buffer.from(after));
      if (read.body.outcome !== "committed") neverSaysUntouched(read, "Z7");
      const judge = journalOf(root);
      try {
        assert.deepEqual(judge.restore(sha(after)), Buffer.from(after));
        assert.deepEqual(judge.restore(sha(before)), Buffer.from(before), "the replaced version is restorable");
      } finally { judge.close(); }
    } finally { await again.close(); }
  });
} finally {
  await rm(scratch, { recursive: true, force: true });
}

const failed = outcomes.filter(outcome => !outcome.ok).length;
const skipped = outcomes.filter(outcome => outcome.ok && outcome.skipped).length;
console.log(`${outcomes.length - failed - skipped} passed, ${skipped} skipped, ${failed} failed`);
