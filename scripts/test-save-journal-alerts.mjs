import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Read-only alerts of the save journal through the real MCP server, on synthetic vaults and journals.
//   node scripts/test-save-journal-alerts.mjs [--only=M1,M2,...] [--scratch=<parent directory>]
// The journals are written by this repository's store.cjs (it stands for the Obsidian extension); the
// server reads them with obsidian_save_journal_alerts over MCP stdio.
//   M1 tools/list shows the tool; two separate lists with what each alert must carry
//   M2 parity with the store's publicationsToVerify() (open and closed), wait included
//   M3 a notice handled by a person moves to closed; after a server restart, same identities, same cursor
//   M4 kept bytes given back, SHA-256 recomputed, for a notice and a loss
//   M5 the journal folder keeps every byte through all the calls; a saturated journal still answers
//   M6 no tool without MCP_SAVE_JOURNAL_DIR; an absent journal is an explicit answer
//   M7 a read that lands between the truncation and the restoration of a created note opens no loss
//   M8 a created note, or its folder, replaced by a symlink out of the vault never copies the target into the journal
//   M9 a real replacement of a created note is recorded as a loss once its write window has passed (clock moved, no wait)
//   M10 a symlink put between the version check and the read of a created note is never journaled
//   M11 a note changed between the version check and the read is not journaled from that read
//   M12 a publication is not confirmed from a note that leads out of the vault
// M7 to M12 reconcile this server's creations at an obsidian_note_create_plan (never by an alerts read), with the
// clock and the file-system ordering controlled from a preload of the server process.
const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = argument("only")?.split(",");
const wanted = name => !only || only.includes(name);

const scratch = await realpath(await mkdtemp(path.join(argument("scratch") ?? os.tmpdir(), "save-journal-alerts-")));
const state = path.join(scratch, "state");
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
const { sha256: hashOf, vaultIdFor } = localRequire(path.join(plugin, "paths.cjs"));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const vault = path.join(scratch, "vault");
const staging = path.join(scratch, "staging");
const receipt = path.join(scratch, "receipt.json");
const WAIT = 15 * 60_000;
const outcomes = [];

const { MCP_SAVE_JOURNAL_DIR: _dir, MCP_SAVE_JOURNAL_READER_MODULE: _module, ...inherited } = process.env;
const env = overrides => ({
  ...inherited,
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault,
  OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_API_KEY: "", OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
  OBSIDIAN_SYNC_HEARTBEAT_FILE: receipt, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-create",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-create",
  OBSIDIAN_HEADLESS_CREATE_PROTECTION: "unprotected-lab",
  OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: staging,
  OPTIMIKE_VAULT_TIMEZONE: "UTC", TZ: "UTC", NODE_ENV: "test",
  MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off", MCP_TOOL_PROFILE: "full",
  MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "error", SEMANTIC_SEARCH_PREWARM: "false",
  LOCALAPPDATA: state, XDG_STATE_HOME: state, OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: path.join(scratch, "lock-root"),
  TMP: scratch, TEMP: scratch, TMPDIR: scratch,
  ...overrides,
});

async function server(overrides = {}) {
  let diagnostics = "";
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: scratch, env: env(overrides), stderr: "pipe" });
  transport.stderr?.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-16384); });
  const client = new Client({ name: "save-journal-alerts", version: "1" });
  await client.connect(transport);
  return { client, diagnostics: () => diagnostics, close: async () => { await client.close().catch(() => {}); } };
}
async function call(instance, args = {}) {
  const result = await instance.client.callTool({ name: "obsidian_save_journal_alerts", arguments: args });
  const text = result.content?.[0]?.text ?? "";
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { error: Boolean(result.isError), body };
}
const names = async instance => new Set((await instance.client.listTools()).tools.map(item => item.name));
const tool = async instance => (await instance.client.listTools()).tools.find(item => item.name === "obsidian_save_journal_alerts");

async function check(name, run) {
  if (!wanted(name.split(" ")[0])) return;
  try {
    await run();
    outcomes.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    outcomes.push({ name, ok: false });
    console.log("FAIL " + name + "\n  " + String(error?.stack ?? error).split("\n").slice(0, 8).join("\n  "));
  }
}

async function freshReceipt() {
  const now = Date.now();
  const iso = epoch => new Date(epoch).toISOString();
  await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(now - 1_000), state: "ok", lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) } }));
}

// Every file of the journal folder (the journal, and any -journal, -wal or -shm beside it): name, size, SHA-256.
async function fingerprint(directory) {
  const result = {};
  for (const name of (await readdir(directory)).sort()) {
    const bytes = await readFile(path.join(directory, name));
    result[name] = `${bytes.byteLength}:${sha(bytes)}`;
  }
  return result;
}

// The journal the extension would keep: written by this repository's store with a clock 40 minutes in the
// past, which then catches up with the present, so the waits are real for the server's own clock.
const root = path.join(scratch, "journal-root");
let journalDirectory;
const BYTES = {
  old: "Old agent bytes, never observed.\n", div: "Agent bytes for Div.\n", obs: "Agent bytes for Obs.\n",
  handled: "Agent bytes for Handled.\n", lossA: "Base\nSaved line A\n", fresh: "New agent bytes.\n",
};
function populate() {
  let clock = Date.now() - 40 * 60_000;
  const j = openJournal({ root, vault, syncRoots: [], now: () => clock, monotonicNow: () => clock });
  try {
    const put = (notePath, content, options = {}) => j.append({ path: notePath, event: "modify", origin: "external",
      observedMs: ++clock, bytes: Buffer.from(content), ...options });
    const prepare = (planId, notePath, content) => {
      const bytes = Buffer.from(content);
      j.preparePublication({ planId, vaultId: vaultIdFor(vault), path: notePath, bytes, sha256: hashOf(bytes), baseSha256: null, observedMs: clock });
    };
    put("Notes/A.md", BYTES.lossA, { origin: "editor-save" });
    put("Notes/A.md", "Base\n");
    put("Notes/B.md", "Base\nSaved line B\n", { origin: "editor-save" });
    put("Notes/B.md", "Base\n");
    const lossB = j.checkDisappearances().find(alert => alert.path === "Notes/B.md");
    j.resolveDisappearance(lossB.seq, lossB.triggerSeq, "ignored");
    prepare("plan-old", "Allowed/Old.md", BYTES.old);
    clock += 1000;
    prepare("plan-div", "Allowed/Div.md", BYTES.div);
    clock += 1000;
    put("Allowed/Div.md", "Someone else's version of Div.\n", { event: "create" });
    prepare("plan-obs", "Allowed/Obs.md", BYTES.obs);
    clock += 1000;
    put("Allowed/Obs.md", BYTES.obs, { event: "create" });
    j.abandonPublication({ planId: "plan-obs" });
    prepare("plan-gone", "Allowed/Gone.md", "Never published.\n");
    j.abandonPublication({ planId: "plan-gone" });
    prepare("plan-pub", "Allowed/Pub.md", "Published bytes.\n");
    clock += 1000;
    put("Allowed/Pub.md", "Published bytes.\n", { event: "create" });
    assert.equal(j.confirmPublication({ planId: "plan-pub", bytes: Buffer.from("Published bytes.\n") }).state, "published");
    prepare("plan-handled", "Allowed/Handled.md", BYTES.handled);
    clock += 1000;
    put("Allowed/Handled.md", "Another version of Handled.\n", { event: "create" });
    clock = Date.now() - 2 * 60_000;
    prepare("plan-new", "Allowed/New.md", BYTES.fresh);
    clock = Date.now();
    journalDirectory = j.directory;
  } finally { j.close(); }
}

const ids = list => list.map(item => item.identity.planId ?? `${item.identity.seq}:${item.identity.triggerSeq}`);
// The store's view, from a connection opened after the calls (it samples the clock when it opens and closes).
function storeView() {
  const j = openJournal({ root, vault, syncRoots: [] });
  try {
    return { open: j.publicationsToVerify(), closed: j.publicationsToVerify({ closed: true }),
      openLosses: j.openDisappearances(), closedLosses: j.closedDisappearances() };
  } finally { j.close(); }
}
const sameNotice = (item, notice) => {
  assert.equal(item.identity.planId, notice.planId);
  assert.equal(item.identity.seq, notice.seq);
  assert.equal(item.identity.triggerSeq, notice.triggerSeq);
  assert.equal(item.state, notice.state);
  assert.equal(item.abandonedAt, notice.abandonedAt);
  assert.equal(item.reason, notice.reason);
  assert.equal(item.reasonCode, notice.reasonCode);
  assert.equal(item.notifiedAt, notice.notifiedAt);
  assert.equal(item.resolution, notice.resolution);
  assert.equal(item.resolvedAt, notice.resolvedAt);
  assert.equal(item.restoration.sha256, notice.sha256);
  assert.equal(item.restoration.size, notice.size);
  assert.equal(item.restoration.copy, notice.copy);
};

try {
  await mkdir(staging, { recursive: true });
  await mkdir(path.join(vault, ".obsidian"), { recursive: true });
  await mkdir(path.join(vault, "Allowed"), { recursive: true });
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), "[]");
  await freshReceipt();
  populate();
  const configured = { MCP_SAVE_JOURNAL_DIR: journalDirectory };

  await check("M1 tools/list shows the tool; losses and publications to verify are two distinct lists", async () => {
    const instance = await server(configured);
    try {
      const listed = await tool(instance);
      assert.ok(listed, "tools/list shows obsidian_save_journal_alerts");
      assert.equal(listed.annotations?.readOnlyHint, true);
      assert.match(listed.description, /Read-only: nothing is repaired, acknowledged, handled or confirmed/);
      assert.match(listed.description, /same machine as the Obsidian Desktop/);
      const { error, body } = await call(instance, {});
      assert.equal(error, false, JSON.stringify(body));
      assert.equal(body.journal.available, true);
      assert.deepEqual(ids(body.publicationsToVerify), ["plan-old", "plan-div", "plan-obs", "plan-handled"]);
      assert.deepEqual(body.losses.map(item => item.path), ["Notes/A.md"]);
      assert.ok(body.losses.every(item => item.kind === "loss" && !item.identity.planId && !item.report.planId), "no notice is a loss");
      assert.ok(body.publicationsToVerify.every(item => item.kind === "publication-to-verify"));
      const byPlan = Object.fromEntries(body.publicationsToVerify.map(item => [item.identity.planId, item]));
      const div = byPlan["plan-div"];
      assert.equal(div.state, "diverged");
      assert.equal(div.identity.seq, 0);
      assert.ok(div.identity.triggerSeq <= -2_000_000_000_000);
      assert.equal(div.reasonCode, "publication-unverified");
      assert.match(div.reason, /another version reached Allowed\/Div\.md/);
      assert.equal(div.restoration.sha256, sha(BYTES.div));
      assert.equal(div.restoration.size, Buffer.byteLength(BYTES.div));
      assert.equal(div.restoration.copy, "intact");
      assert.match(div.restoration.readerCommand, new RegExp(`reader\\.cjs get ".+" ${sha(BYTES.div)}$`));
      assert.deepEqual(div.statusAction, { tool: "obsidian_note_create_status", arguments: { planRef: "obsidian-note-create:v1:plan-div" } });
      assert.equal(div.notifiedAt, null);
      assert.equal(div.status, "open");
      const obs = byPlan["plan-obs"];
      assert.equal(obs.state, "observed");
      assert.ok(Date.parse(obs.abandonedAt), "an abandoned notice carries its date");
      assert.match(obs.reason, /a server then abandoned it/);
      assert.equal(byPlan["plan-old"].state, "prepared");
      const closed = (await call(instance, { state: "closed" })).body;
      assert.deepEqual(closed.publicationsToVerify, []);
      assert.deepEqual(closed.losses.map(item => [item.path, item.resolution, Boolean(item.resolvedAt)]), [["Notes/B.md", "ignored", true]]);
    } finally { await instance.close(); }
  });

  await check("M2 open and closed lists equal the store's publicationsToVerify(), wait included", async () => {
    const instance = await server(configured);
    let open, closed, all;
    try {
      open = (await call(instance, { state: "open" })).body;
      closed = (await call(instance, { state: "closed" })).body;
      all = (await call(instance, { state: "all", limit: 200 })).body;
    } finally { await instance.close(); }
    const store = storeView();
    assert.deepEqual(ids(open.publicationsToVerify), store.open.map(notice => notice.planId));
    open.publicationsToVerify.forEach((item, index) => sameNotice(item, store.open[index]));
    assert.deepEqual(ids(closed.publicationsToVerify), store.closed.map(notice => notice.planId));
    closed.publicationsToVerify.forEach((item, index) => sameNotice(item, store.closed[index]));
    // A plan within its wait is in neither list; a plan prepared, never observed nor abandoned, past its wait,
    // is a notice and never a loss.
    const everywhere = [...all.publicationsToVerify, ...all.losses];
    assert.ok(!everywhere.some(item => item.identity.planId === "plan-new"), "plan-new is still within its wait");
    assert.ok(!store.open.some(notice => notice.planId === "plan-new"));
    assert.ok(open.publicationsToVerify.some(item => item.identity.planId === "plan-old" && item.state === "prepared"));
    assert.ok(!all.losses.some(item => JSON.stringify(item).includes("plan-old")), "plan-old is never a loss");
    for (const absent of ["plan-gone", "plan-pub"]) assert.ok(!everywhere.some(item => item.identity.planId === absent), absent);
    assert.deepEqual(open.losses.map(item => [item.identity.seq, item.identity.triggerSeq]),
      store.openLosses.map(alert => [alert.seq, alert.triggerSeq]));
    assert.deepEqual(closed.losses.map(item => [item.identity.seq, item.identity.triggerSeq]),
      store.closedLosses.map(alert => [alert.seq, alert.triggerSeq]));
  });

  await check("M3 a notice handled by a person moves to closed; after a restart, same identities and the same cursor", async () => {
    let instance = await server(configured);
    let first, page1;
    try {
      first = (await call(instance, { state: "all", limit: 200 })).body;
      page1 = (await call(instance, { state: "open", limit: 2 })).body;
      assert.equal(page1.publicationsToVerify.length, 2);
      assert.ok(page1.nextCursor, "a cursor for the next page");
    } finally { await instance.close(); }
    // A person is shown the notice, then handles it, with the store's functions, as the extension does.
    const j = openJournal({ root, vault, syncRoots: [] });
    try {
      const notice = j.publicationsToVerify().find(item => item.planId === "plan-handled");
      j.markNotified([notice]);
      j.resolveDisappearances([notice], "ignored");
    } finally { j.close(); }
    instance = await server(configured);
    try {
      const again = (await call(instance, { state: "all", limit: 200 })).body;
      const handled = again.publicationsToVerify.find(item => item.identity.planId === "plan-handled");
      assert.equal(handled.status, "closed");
      assert.equal(handled.resolution, "ignored");
      assert.ok(Date.parse(handled.resolvedAt));
      assert.ok(Date.parse(handled.notifiedAt));
      const before = first.publicationsToVerify.find(item => item.identity.planId === "plan-handled");
      assert.deepEqual(handled.identity, before.identity, "the same identity after handling and restart");
      assert.equal(handled.alertId, before.alertId);
      // Every alert keeps its identity across the restart.
      const identities = body => [...body.publicationsToVerify, ...body.losses].map(item => item.alertId).sort();
      assert.deepEqual(identities(again), identities(first));
      // The cursor from the previous server process still resumes after the same position.
      const page2 = (await call(instance, { state: "open", limit: 200, cursor: page1.nextCursor }));
      assert.equal(page2.error, false, JSON.stringify(page2.body));
      assert.deepEqual(ids(page2.body.publicationsToVerify), ["plan-obs"], "resumes after plan-div; plan-handled is closed now");
      assert.deepEqual(page2.body.losses.map(item => item.path), ["Notes/A.md"]);
      const mismatch = await call(instance, { state: "closed", cursor: page1.nextCursor });
      assert.equal(mismatch.error, true);
      assert.equal(mismatch.body.error.code, "alerts_cursor_filter_mismatch");
      const invalid = await call(instance, { state: "open", cursor: "bm90LWEtY3Vyc29y" });
      assert.equal(invalid.body.error.code, "invalid_alerts_cursor");
    } finally { await instance.close(); }
    // The history stays: the closed notice is in the store's closed list too.
    assert.ok(storeView().closed.some(notice => notice.planId === "plan-handled" && notice.resolution === "ignored"));
  });

  await check("M4 the kept bytes come back with their SHA-256 recomputed, for a notice and a loss", async () => {
    const instance = await server(configured);
    try {
      const notice = await call(instance, { alertId: "publication:plan-div", includeBytes: true });
      assert.equal(notice.error, false, JSON.stringify(notice.body));
      assert.equal(notice.body.restored.available, true);
      assert.equal(notice.body.restored.sha256, sha(BYTES.div));
      assert.equal(notice.body.restored.verified, true);
      assert.equal(sha(Buffer.from(notice.body.restored.base64, "base64")), sha(BYTES.div));
      assert.equal(notice.body.restored.text, BYTES.div);
      const lossId = (await call(instance, {})).body.losses[0].alertId;
      const loss = await call(instance, { alertId: lossId, includeBytes: true });
      assert.equal(loss.error, false, JSON.stringify(loss.body));
      assert.equal(loss.body.alert.kind, "loss");
      assert.equal(loss.body.restored.sha256, sha(BYTES.lossA));
      assert.equal(Buffer.from(loss.body.restored.base64, "base64").toString("utf8"), BYTES.lossA);
      // The same bytes as the store's restoration of these alerts.
      const j = openJournal({ root, vault, syncRoots: [] });
      try {
        const { seq, triggerSeq } = notice.body.alert.identity;
        assert.equal(sha(j.restoreDisappearance(seq, triggerSeq)), notice.body.restored.sha256);
        const lost = loss.body.alert.identity;
        assert.equal(sha(j.restoreDisappearance(lost.seq, lost.triggerSeq)), loss.body.restored.sha256);
      } finally { j.close(); }
      const missing = await call(instance, { alertId: "publication:plan-none", includeBytes: true });
      assert.equal(missing.body.error.code, "alert_not_found");
      const noId = await call(instance, { includeBytes: true });
      assert.equal(noId.body.error.code, "include_bytes_needs_alert_id");
    } finally { await instance.close(); }
  });

  await check("M5 no byte of the journal folder changes through all the calls; a saturated journal still answers", async () => {
    const before = await fingerprint(journalDirectory);
    const instance = await server(configured);
    try {
      for (const args of [{}, { state: "closed" }, { state: "all", limit: 1 }, { alertId: "publication:plan-div", includeBytes: true },
        { alertId: "publication:plan-handled" }]) {
        const answer = await call(instance, args);
        assert.equal(answer.error, false, JSON.stringify(answer.body));
      }
      const lossId = (await call(instance, {})).body.losses[0].alertId;
      assert.equal((await call(instance, { alertId: lossId, includeBytes: true })).error, false);
    } finally { await instance.close(); }
    assert.deepEqual(await fingerprint(journalDirectory), before, "the journal folder is byte for byte the same");
    // A saturated journal (agent writes suspended): the tool still reads it.
    const fullRoot = path.join(scratch, "journal-full");
    await mkdir(fullRoot);
    await writeFile(path.join(fullRoot, "settings.json"), JSON.stringify({ retentionDays: 30, maxBytes: 256 * 1024 }));
    const fill = openJournal({ root: fullRoot, vault, syncRoots: [] });
    let fullDirectory;
    try {
      let refused = false;
      for (let i = 0; i < 100 && !refused; i++) {
        try { fill.append({ path: `Filler/${i}.md`, event: "create", origin: "editor-save", bytes: Buffer.from(("capacity filler " + i + "\n").repeat(1000)), observedMs: Date.now() }); }
        catch (error) { assert.equal(error.code, "JOURNAL_CAPACITY"); refused = true; }
      }
      assert.equal(refused, true);
      assert.equal(fill.capacityStatus().saturated, true, "the journal is saturated");
      fullDirectory = fill.directory;
    } finally { fill.close(); }
    const saturatedBefore = await fingerprint(fullDirectory);
    const saturated = await server({ MCP_SAVE_JOURNAL_DIR: fullDirectory });
    try {
      const answer = await call(saturated, { state: "all" });
      assert.equal(answer.error, false, JSON.stringify(answer.body));
      assert.equal(answer.body.journal.available, true);
      assert.ok(Array.isArray(answer.body.losses) && Array.isArray(answer.body.publicationsToVerify));
      // A cursor belongs to its journal.
      const page = (await call(saturated, { state: "all", limit: 1 })).body;
      const other = await server(configured);
      try {
        const own = (await call(other, { state: "open", limit: 1 })).body.nextCursor;
        const foreign = await call(saturated, { state: "open", cursor: own });
        assert.equal(foreign.body.error.code, "alerts_cursor_journal_mismatch", JSON.stringify(foreign.body) + JSON.stringify(page));
      } finally { await other.close(); }
    } finally { await saturated.close(); }
    assert.deepEqual(await fingerprint(fullDirectory), saturatedBefore);
  });

  await check("M6 no tool without MCP_SAVE_JOURNAL_DIR; an absent journal is an explicit answer", async () => {
    const bare = await server();
    try { assert.equal((await names(bare)).has("obsidian_save_journal_alerts"), false, "the tool is absent without its setting"); }
    finally { await bare.close(); }
    const empty = path.join(scratch, "no-journal");
    await mkdir(empty);
    for (const directory of [empty, path.join(scratch, "missing-folder")]) {
      const instance = await server({ MCP_SAVE_JOURNAL_DIR: directory });
      try {
        assert.equal((await names(instance)).has("obsidian_save_journal_alerts"), true);
        const answer = await call(instance, {});
        assert.equal(answer.error, true, "never an empty list");
        assert.equal(answer.body.journal.available, false);
        assert.equal(answer.body.error.code, "save_journal_absent");
        assert.equal(answer.body.losses, undefined);
        assert.equal(answer.body.publicationsToVerify, undefined);
      } finally { await instance.close(); }
    }
    // No code from the vault: a reader module inside the vault is refused, never loaded.
    const planted = path.join(vault, ".obsidian", "plugins", "optimike-save-journal");
    await mkdir(planted, { recursive: true });
    await writeFile(path.join(planted, "reader.cjs"), "require('node:fs').writeFileSync(process.env.PLANTED_MARK, 'loaded');\n");
    const mark = path.join(scratch, "planted-loaded");
    const instance = await server({ ...configured, MCP_SAVE_JOURNAL_READER_MODULE: path.join(planted, "reader.cjs"), PLANTED_MARK: mark });
    try {
      const answer = await call(instance, {});
      assert.equal(answer.error, true);
      assert.equal(answer.body.error.code, "save_journal_reader_in_vault");
    } finally { await instance.close(); }
    await assert.rejects(readFile(mark), { code: "ENOENT" }, "the module in the vault never ran");
  });

  // A creation this server prepared and confirmed, watched by the server's own reconciliation: it runs at startup and at
  // each obsidian_note_create_plan (OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR), never by an alerts read.
  async function createdNote(label, relative, content) {
    const file = path.join(vault, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
    const root = path.join(scratch, "r3-" + label);
    const bytes = Buffer.from(content);
    const j = openJournal({ root, vault, syncRoots: [] });
    try {
      j.preparePublication({ planId: "plan-" + label, vaultId: vaultIdFor(vault), path: relative, bytes, sha256: hashOf(bytes), baseSha256: null, observedMs: Date.now() });
      assert.equal(j.confirmPublication({ planId: "plan-" + label, bytes }).state, "published");
      return { root, file, relative, directory: j.directory };
    } finally { j.close(); }
  }
  const openLossesOf = async (instance, relative) => {
    const answer = await call(instance, { state: "open" });
    assert.equal(answer.error, false, JSON.stringify(answer.body));
    return answer.body.losses.filter(loss => loss.path === relative);
  };
  // The next obsidian_note_create_plan reconciles this server's creations before it answers.
  let triggers = 0;
  async function reconcileNow(instance) {
    await freshReceipt();
    const n = ++triggers;
    await instance.client.callTool({ name: "obsidian_note_create_plan", arguments: { path: `Allowed/Trigger-${n}.md`, idempotencyKey: `trigger-${process.pid}-${n}`, content: "Trigger.\n" } });
    const { last } = (await call(instance, { state: "open" })).body.serverReconciliation;
    assert.deepEqual([last.trigger, last.done], ["obsidian_note_create_plan", true], JSON.stringify(last));
    return last;
  }
  // Time and file-system ordering are controlled from a preload of the server process, never by waiting: the clock is
  // moved past the 2 s write window, and a file-system call of the guarded read hands control to a swap at its most
  // unfavorable moment (just after the stat of the note, or just after the real path of the note was resolved), once
  // armed: the reconciliation of the server's startup has passed, the one of the next plan is the one that is swapped.
  const preload = path.join(scratch, "reconcile-preload.mjs");
  await writeFile(preload, `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const fs = require("node:fs"), fsp = require("node:fs/promises"), path = require("node:path");
const shift = Number(process.env.SJ_CLOCK_SHIFT_MS) || 0;
if (shift) { const now = Date.now.bind(Date); Date.now = () => now() + shift; }
const file = process.env.SJ_SWAP_FILE;
if (file) {
  let fired = false;
  const swap = {
    "link-file": () => { fs.rmSync(file); fs.symlinkSync(process.env.SJ_SWAP_TARGET, file); },
    "link-folder": () => { const dir = path.dirname(file); fs.renameSync(dir, dir + "-moved"); fs.symlinkSync(process.env.SJ_SWAP_TARGET, dir); },
    rewrite: () => fs.writeFileSync(file, "Rewritten between the version check and the read.\\n"),
  }[process.env.SJ_SWAP_ACTION];
  const real = fsp[process.env.SJ_SWAP_AFTER];
  fsp[process.env.SJ_SWAP_AFTER] = async function (name, ...rest) {
    const result = await real.call(this, name, ...rest);
    if (!fired && String(name) === file && fs.existsSync(process.env.SJ_SWAP_ARM)) { fired = true; swap(); fs.writeFileSync(process.env.SJ_SWAP_MARK, "swapped"); }
    return result;
  };
}
`);
  const preloaded = extra => ({ ...extra, NODE_OPTIONS: [inherited.NODE_OPTIONS, "--import=" + pathToFileURL(preload).href].filter(Boolean).join(" ") });
  const PAST_WINDOW = { SJ_CLOCK_SHIFT_MS: "10000" };
  const journaled = async note => {
    const reader = openReader(note.directory);
    try { return [...reader.entries({ path: note.relative })].map(entry => ({ sha256: entry.sha256, size: entry.size, text: reader.restore(entry.sha256)?.toString() })); }
    finally { reader.close(); }
  };

  await check("M7 a read between the truncation and the restoration of a created note opens no loss", async () => {
    const original = "Agent creation, rewritten in place with the same bytes.\n";
    const note = await createdNote("overlap", "Allowed/Overlap.md", original);
    const first = await server({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: note.root });
    try {
      await writeFile(note.file, "");           // truncated: the in-place write has not restored its bytes yet
      await reconcileNow(first);                // the read lands here
      await writeFile(note.file, original);     // the completed write gives back the exact original bytes
    } finally { await first.close(); }
    const later = await server(preloaded({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: note.root, ...PAST_WINDOW }));
    try {
      await reconcileNow(later);
      assert.deepEqual((await openLossesOf(later, note.relative)).map(loss => loss.alertId), [], "no loss alert for a write that restored the original bytes");
    } finally { await later.close(); }
    assert.equal((await journaled(note)).filter(entry => entry.size === 0).length, 0, "the empty buffer was never journaled");
  });

  const secret = "Synthetic private bytes living outside the vault.\n";
  const outside = path.join(scratch, "outside");
  await mkdir(path.join(outside, "dir"), { recursive: true });
  await writeFile(path.join(outside, "target.md"), secret);
  await writeFile(path.join(outside, "dir", "Inside.md"), secret);

  await check("M8 a created note, or its folder, replaced by a symlink out of the vault never copies the target into the journal", async () => {
    const leaks = [];
    for (const [label, relative, replace] of [
      ["link-file", "Allowed/LinkFile.md", async note => { await rm(note.file); await symlink(path.join(outside, "target.md"), note.file); }],
      ["link-folder", "Allowed/Linked/Inside.md", async note => {
        const folder = path.dirname(note.file);
        await rename(folder, folder + "-moved");
        await symlink(path.join(outside, "dir"), folder);
      }],
    ]) {
      const note = await createdNote(label, relative, "Agent creation " + label + ".\n");
      await replace(note);
      const instance = await server(preloaded({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: note.root, ...PAST_WINDOW }));
      try { await reconcileNow(instance); } finally { await instance.close(); }
      const leaked = (await journaled(note)).filter(entry => entry.sha256 === sha(secret));
      if (leaked.length) leaks.push(label + " (" + leaked.map(entry => entry.text.trim()).join("|") + ")");
    }
    assert.deepEqual(leaks, [], "the target's bytes were read back from the journal");
  });

  // The swap of M8 caught between the version check and the read, in the order the guarded read takes: the note is
  // checked (stat), its real path resolved and inside the vault, then opened. A substitution after either step reads
  // another file than the one checked, whose version differs: nothing of it is journaled.
  await check("M10 a symlink out of the vault put between the check and the read is never journaled", async () => {
    const leaks = [];
    for (const [label, relative, after, action, target] of [
      ["after-stat-file", "Allowed/SwapStat.md", "stat", "link-file", path.join(outside, "target.md")],
      ["after-realpath-file", "Allowed/SwapReal.md", "realpath", "link-file", path.join(outside, "target.md")],
      ["after-realpath-folder", "Allowed/SwapFolder/Inside.md", "realpath", "link-folder", path.join(outside, "dir")],
    ]) {
      const note = await createdNote(label, relative, "Agent creation " + label + ".\n");
      const mark = path.join(scratch, "swapped-" + label), arm = path.join(scratch, "arm-" + label);
      const instance = await server(preloaded({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: note.root, ...PAST_WINDOW,
        SJ_SWAP_FILE: note.file, SJ_SWAP_AFTER: after, SJ_SWAP_ACTION: action, SJ_SWAP_TARGET: target, SJ_SWAP_MARK: mark, SJ_SWAP_ARM: arm }));
      try {
        await writeFile(arm, "");
        assert.equal((await reconcileNow(instance)).unread, 1, label + ": the swapped note is left unread");
      } finally { await instance.close(); }
      assert.equal(await readFile(mark, "utf8"), "swapped", label + ": the swap happened inside the guarded read");
      const leaked = (await journaled(note)).filter(entry => entry.sha256 === sha(secret));
      if (leaked.length) leaks.push(label);
    }
    assert.deepEqual(leaks, [], "the target's bytes were read back from the journal");
  });

  await check("M11 a note changed between the version check and the read is not journaled from that read", async () => {
    const note = await createdNote("changed", "Allowed/Changed.md", "Agent creation, checked and then rewritten.\n");
    const mark = path.join(scratch, "swapped-changed"), arm = path.join(scratch, "arm-changed");
    const instance = await server(preloaded({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: note.root, ...PAST_WINDOW,
      SJ_SWAP_FILE: note.file, SJ_SWAP_AFTER: "stat", SJ_SWAP_ACTION: "rewrite", SJ_SWAP_MARK: mark, SJ_SWAP_ARM: arm }));
    try {
      await writeFile(arm, "");
      assert.equal((await reconcileNow(instance)).unread, 1, "the rewritten note is left unread");
    } finally { await instance.close(); }
    assert.equal(await readFile(mark, "utf8"), "swapped", "the rewrite happened between the check and the read");
    const rewritten = await journaled(note);
    assert.deepEqual(rewritten.filter(entry => entry.text?.startsWith("Rewritten between")), [], "the rewritten bytes were not read as the checked file");
  });

  await check("M9 a real replacement of a created note is judged once its write window has passed, not before", async () => {
    const note = await createdNote("replaced", "Allowed/Replaced.md", "Agent creation, about to be replaced.\n");
    await writeFile(note.file, "Another device's version.\n");
    const early = await server({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: note.root });
    try { await reconcileNow(early); assert.deepEqual(await openLossesOf(early, note.relative), [], "just written: not judged yet"); } finally { await early.close(); }
    const later = await server(preloaded({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: note.root, ...PAST_WINDOW }));
    try { await reconcileNow(later); assert.equal((await openLossesOf(later, note.relative)).length, 1, "past the window: the loss is open"); } finally { await later.close(); }
  });

  // The confirmation of a publication reads the note through the same guarded read: a note that is a symlink out of the
  // vault is never confirmed as published from the bytes behind it, even when they are the plan's own.
  await check("M12 a publication is not confirmed from a note that leads out of the vault", async () => {
    const confirmRoot = path.join(scratch, "r3-confirm");
    Object.assign(process.env, env({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: confirmRoot }));
    const { confirmTrialPublication } = await import("../dist/services/operations/publicationJournalTrial.js");
    const content = "Agent creation, confirmed after its publication.\n";
    const bytes = Buffer.from(content);
    const prepare = (planId, relative) => {
      const j = openJournal({ root: confirmRoot, vault, syncRoots: [] });
      try { j.preparePublication({ planId, vaultId: vaultIdFor(vault), path: relative, bytes, sha256: hashOf(bytes), baseSha256: null, observedMs: Date.now() }); }
      finally { j.close(); }
      return { operationId: planId, path: relative, saveJournalPrepared: true };
    };
    await writeFile(path.join(outside, "same-bytes.md"), content);
    const plain = prepare("plan-confirm-plain", "Allowed/ConfirmPlain.md");
    await writeFile(path.join(vault, plain.path), content);
    assert.equal((await confirmTrialPublication(plain)).confirmed, true, "a note of the vault with the plan's bytes is confirmed");
    const linked = prepare("plan-confirm-link", "Allowed/ConfirmLink.md");
    await symlink(path.join(outside, "same-bytes.md"), path.join(vault, linked.path));
    assert.equal((await confirmTrialPublication(linked)).confirmed, false, "a note that leads out of the vault is not confirmed");
  });
} finally {
  const failed = outcomes.filter(item => !item.ok);
  console.log(`\n${outcomes.length - failed.length}/${outcomes.length} passed on ${process.platform}${failed.length ? "; failed: " + failed.map(item => item.name.split(" ")[0]).join(", ") : ""}`);
  if (process.env.MCP_TEST_KEEP_STATE !== "1") await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  else console.log("kept " + scratch);
  if (failed.length) process.exitCode = 1;
}
