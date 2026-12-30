import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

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
//   M9 a real replacement of a created note is skipped (recent-write, counted) inside its 2 s write window and recorded as a
//      loss at the same server's next trigger past it, with the creation's exact bytes kept (clock set, no wait)
//   M10 a symlink put between the open, the version check and the read of a created note is never journaled
//   M11 a note changed between the version check and the read is not journaled from that read
//   M12 a publication is not confirmed from a note that leads out of the vault
//   M13 a symlink and a regular file swapped at each step of the read, or a hard link to a file out of the vault, never
//       put the outside bytes into the journal (the bytes come from the file the kernel resolves as the note once open)
//   M14 a watched note no run can read is named across restarts, until it is read again, found absent or no longer watched
//   M15 a reconciliation makes no thread-pool request for each watched note
// M7 to M15 reconcile this server's creations at an obsidian_note_create_plan (never by an alerts read), with the
// clock and the file-system ordering controlled from a preload of the server process. They run on Linux only.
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
const { openReader, openAlertReader } = localRequire(path.join(plugin, "reader.cjs"));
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
// M7 to M15 exercise the guarded read of a created note (/proc/self/fd, symbolic links), which exists on Linux only.
// Elsewhere that read answers identity-unavailable, checked on Windows by test-headless-note-create.mjs: they are
// listed as skipped, never counted as passed. M1 to M6 run on every platform.
const skippedOffLinux = [];
async function checkOnLinux(name, run) {
  if (process.platform === "linux") return check(name, run);
  if (wanted(name.split(" ")[0])) skippedOffLinux.push(name.split(" ")[0]);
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
  async function createdNote(label, relative, content, journalLabel = label) {
    const file = path.join(vault, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
    const root = path.join(scratch, "r3-" + journalLabel);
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
  // Time and file-system ordering are controlled from a preload of the server process, never by waiting. The clock is
  // moved past the 2 s write window (SJ_CLOCK_SHIFT_MS), or set from a file the test rewrites (SJ_CLOCK_FILE:
  // "<anchor ms> <set at, real ms> <rate>", read at each Date.now; always moved forward). A step of the guarded read on
  // the note hands control to a swap at its most unfavorable moment, once armed (the reconciliation of the server's
  // startup has passed, the one of the next plan is the one that is swapped): after the open of the note's path, after the first stat of the descriptor opened on it (fstat: its version taken), or after a readlink of
  // that descriptor in /proc/self/fd. SJ_SWAP_AFTER=each swaps after every one of these steps (toggle: a symlink out of
  // the vault and a regular file replace each other). The mark lists the steps at which a swap happened.
  const preload = path.join(scratch, "reconcile-preload.mjs");
  await writeFile(preload, `import { createRequire, syncBuiltinESMExports } from "node:module";
const require = createRequire(import.meta.url);
const fs = require("node:fs"), path = require("node:path");
const shift = Number(process.env.SJ_CLOCK_SHIFT_MS) || 0, clock = process.env.SJ_CLOCK_FILE;
if (shift || clock) {
  const now = Date.now.bind(Date);
  Date.now = () => {
    if (clock) { const [anchor, at, rate] = fs.readFileSync(clock, "utf8").split(" ").map(Number); return Math.floor(anchor + (now() - at) * rate); }
    return now() + shift;
  };
}
const file = process.env.SJ_SWAP_FILE;
if (file) {
  const target = process.env.SJ_SWAP_TARGET, after = process.env.SJ_SWAP_AFTER, log = [];
  const swap = {
    "link-file": () => { fs.rmSync(file); fs.symlinkSync(target, file); },
    "link-folder": () => { const dir = path.dirname(file); fs.renameSync(dir, dir + "-moved"); fs.symlinkSync(target, dir); },
    rewrite: () => fs.writeFileSync(file, "Rewritten between the version check and the read.\\n"),
    toggle: () => { const linked = fs.lstatSync(file).isSymbolicLink(); fs.rmSync(file);
      if (linked) fs.writeFileSync(file, "Regular file in the vault.\\n"); else fs.symlinkSync(target, file);
      return linked ? "symlink replaced by a regular file" : "regular file replaced by a symlink"; },
  }[process.env.SJ_SWAP_ACTION];
  const record = line => { log.push(line); fs.writeFileSync(process.env.SJ_SWAP_MARK, log.join("\\n")); };
  const step = name => {
    if (!fs.existsSync(process.env.SJ_SWAP_ARM) || (after !== "each" && (after !== name || log.length))) return;
    record(name + ": " + (swap() ?? process.env.SJ_SWAP_ACTION));
  };
  // The descriptors the guarded read opened on the note, and whether their version was taken. A swap goes through the
  // same functions (its writes open the note too): it is never taken for the read.
  const read = new Map();
  let swapping = false;
  const during = name => { swapping = true; try { step(name); } finally { swapping = false; } };
  const realOpen = fs.openSync, realStat = fs.fstatSync, realReadlink = fs.readlinkSync, realClose = fs.closeSync;
  fs.openSync = function (target, ...rest) {
    if (swapping || String(target) !== file) return realOpen.call(this, target, ...rest);
    let fd;
    // An open of the note that is refused is recorded (no swap: there is no descriptor to swap under).
    try { fd = realOpen.call(this, target, ...rest); } catch (error) {
      if (after === "each" && fs.existsSync(process.env.SJ_SWAP_ARM)) record("open refused: " + error.code);
      throw error;
    }
    read.set(fd, false);
    during("open");
    return fd;
  };
  fs.fstatSync = function (fd, ...rest) {
    const result = realStat.call(this, fd, ...rest);
    if (!swapping && read.get(fd) === false) { read.set(fd, true); during("fstat"); }
    return result;
  };
  fs.readlinkSync = function (target, ...rest) {
    const result = realReadlink.call(this, target, ...rest);
    if (!swapping && read.has(Number(/^\\/proc\\/self\\/fd\\/(\\d+)$/.exec(String(target))?.[1]))) during("readlink");
    return result;
  };
  fs.closeSync = function (fd) { if (!swapping) read.delete(fd); return realClose.call(this, fd); };
  syncBuiltinESMExports();
}
`);
  const preloaded = extra => ({ ...extra, NODE_OPTIONS: [inherited.NODE_OPTIONS, "--import=" + pathToFileURL(preload).href].filter(Boolean).join(" ") });
  const PAST_WINDOW = { SJ_CLOCK_SHIFT_MS: "10000" };
  // The server clock as a file: anchor at the given time and move at the given rate (0.001: 1 ms per real second).
  const setClock = (clock, anchor, rate = 1) => writeFile(clock, `${Math.floor(anchor)} ${Date.now()} ${rate}`);
  // The kernel time of a file's last change (its ctime), against which the server's 2 s write window is measured.
  const changedAt = async file => Number((await stat(file, { bigint: true })).ctimeNs / 1_000_000n);
  const journaled = async note => {
    const reader = openReader(note.directory);
    try { return [...reader.entries({ path: note.relative })].map(entry => ({ sha256: entry.sha256, size: entry.size, text: reader.restore(entry.sha256)?.toString() })); }
    finally { reader.close(); }
  };

  await checkOnLinux("M7 a read between the truncation and the restoration of a created note opens no loss", async () => {
    const original = "Agent creation, rewritten in place with the same bytes.\n";
    const note = await createdNote("overlap", "Allowed/Overlap.md", original);
    const clock = path.join(scratch, "clock-overlap");
    await setClock(clock, Date.now());
    const first = await server(preloaded({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: note.root, SJ_CLOCK_FILE: clock }));
    try {
      await writeFile(note.file, "");           // truncated: the in-place write has not restored its bytes yet
      await setClock(clock, await changedAt(note.file) + 500, 0.001); // the read lands 0.5 s after the truncation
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

  await checkOnLinux("M8 a created note, or its folder, replaced by a symlink out of the vault never copies the target into the journal", async () => {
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

  // The swap of M8 caught inside the guarded read, in the order it takes: the note's path is opened once (a final
  // symlink is not followed), the descriptor's version is taken (fstat), the path the kernel resolves for that descriptor
  // is compared with the note's real path, the bytes are read, then version and path are checked again. A substitution
  // after the open or after the version was taken leaves the descriptor on a file that is no longer the note: nothing of
  // it is journaled. (Before, the note was checked by stat and realpath before the open; those steps are gone, and the
  // symlink already in place at the open is M8 and M13.)
  await checkOnLinux("M10 a symlink out of the vault put between the open, the check and the read is never journaled", async () => {
    const leaks = [];
    for (const [label, relative, after, action, target] of [
      ["after-open-file", "Allowed/SwapOpen.md", "open", "link-file", path.join(outside, "target.md")],
      ["after-fstat-file", "Allowed/SwapStat.md", "fstat", "link-file", path.join(outside, "target.md")],
      ["after-fstat-folder", "Allowed/SwapFolder/Inside.md", "fstat", "link-folder", path.join(outside, "dir")],
      // After the path was checked once: the note's folder moved away during the read is caught by the check after it.
      ["after-readlink-folder", "Allowed/SwapChecked/Inside.md", "readlink", "link-folder", path.join(outside, "dir")],
    ]) {
      const note = await createdNote(label, relative, "Agent creation " + label + ".\n");
      const mark = path.join(scratch, "swapped-" + label), arm = path.join(scratch, "arm-" + label);
      const instance = await server(preloaded({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: note.root, ...PAST_WINDOW,
        SJ_SWAP_FILE: note.file, SJ_SWAP_AFTER: after, SJ_SWAP_ACTION: action, SJ_SWAP_TARGET: target, SJ_SWAP_MARK: mark, SJ_SWAP_ARM: arm }));
      try {
        await writeFile(arm, "");
        assert.equal((await reconcileNow(instance)).unread, 1, label + ": the swapped note is left unread");
      } finally { await instance.close(); }
      assert.equal(await readFile(mark, "utf8"), after + ": " + action, label + ": the swap happened inside the guarded read");
      const leaked = (await journaled(note)).filter(entry => entry.sha256 === sha(secret));
      if (leaked.length) leaks.push(label);
    }
    assert.deepEqual(leaks, [], "the target's bytes were read back from the journal");
  });

  await checkOnLinux("M11 a note changed between the version check and the read is not journaled from that read", async () => {
    const note = await createdNote("changed", "Allowed/Changed.md", "Agent creation, checked and then rewritten.\n");
    const mark = path.join(scratch, "swapped-changed"), arm = path.join(scratch, "arm-changed");
    const instance = await server(preloaded({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: note.root, ...PAST_WINDOW,
      SJ_SWAP_FILE: note.file, SJ_SWAP_AFTER: "fstat", SJ_SWAP_ACTION: "rewrite", SJ_SWAP_MARK: mark, SJ_SWAP_ARM: arm }));
    try {
      await writeFile(arm, "");
      assert.equal((await reconcileNow(instance)).unread, 1, "the rewritten note is left unread");
    } finally { await instance.close(); }
    assert.equal(await readFile(mark, "utf8"), "fstat: rewrite", "the rewrite happened between the check and the read");
    const rewritten = await journaled(note);
    assert.deepEqual(rewritten.filter(entry => entry.text?.startsWith("Rewritten between")), [], "the rewritten bytes were not read as the checked file");
  });

  // The cost of the 2 s write window, shown as a property: a loss that happens less than RECENT_WRITE_MS before a trigger
  // is not recorded at that trigger (the note is skipped, counted as recent-write), but at the same server's next trigger
  // past the window, and the journal still gives back the creation's exact bytes. One server: a note skipped at a trigger
  // must be read again at the next one, not only by a server that starts later. The server's clock is set from a file,
  // never by waiting, and only moves forward.
  await checkOnLinux("M9 a real replacement of a created note is skipped inside its write window, then recorded as a loss at the same server's next trigger past it, nothing lost", async () => {
    const original = "Agent creation, about to be replaced.\n", replaced = "Another device's version.\n";
    const note = await createdNote("replaced", "Allowed/Replaced.md", original);
    await writeFile(note.file, replaced);
    const changed = await changedAt(note.file);
    // The server's clock stands 0.5 s after the replacement, however long the server takes to start.
    const clock = path.join(scratch, "clock-replaced");
    await setClock(clock, changed + 500, 0.001);
    const instance = await server(preloaded({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: note.root, SJ_CLOCK_FILE: clock }));
    try {
      const first = await reconcileNow(instance);
      assert.deepEqual([first.unread, first.skipped], [1, { "recent-write": 1 }], JSON.stringify(first));
      assert.deepEqual(first.unreadPaths, [{ path: note.relative, reason: "recent-write" }]);
      assert.equal((await call(instance, {})).body.unreadNotes?.total, 0, "a note being written leaves no lasting trace");
      assert.deepEqual(await openLossesOf(instance, note.relative), [], "just written: not judged yet");
      await setClock(clock, changed + 10_000);                            // the same server's next trigger, past the window
      const second = await reconcileNow(instance);
      assert.deepEqual([second.unread, second.skipped], [0, {}], JSON.stringify(second));
      const losses = await openLossesOf(instance, note.relative);
      assert.equal(losses.length, 1, "past the window, the same server's next trigger records the loss");
      const restored = (await call(instance, { alertId: losses[0].alertId, includeBytes: true })).body.restored;
      assert.equal(restored?.verified, true, JSON.stringify(restored));
      assert.equal(restored.sha256, sha(original), "the journal gives back the creation's exact bytes");
    } finally { await instance.close(); }
    const entries = await journaled(note);
    assert.ok(entries.some(entry => entry.sha256 === sha(original)), "the creation's bytes are still in the journal");
    assert.ok(entries.some(entry => entry.sha256 === sha(replaced)), "the version that replaced it is recorded too");
  });

  // The confirmation of a publication reads the note through the same guarded read: a note that is a symlink out of the
  // vault is never confirmed as published from the bytes behind it, even when they are the plan's own.
  await checkOnLinux("M12 a publication is not confirmed from a note that leads out of the vault", async () => {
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

  // Every plan and apply reads every watched note: a read through the thread pool costs over ten times a direct one, for
  // each note. Counted, not timed: no thread-pool file request for each note, and the server still answers in between.
  await checkOnLinux("M15 a reconciliation reads its watched notes without a thread-pool request for each, and lets the server run", async () => {
    const notes = 300, journalRoot = path.join(scratch, "r3-cost");
    Object.assign(process.env, env({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: journalRoot }));
    await mkdir(path.join(vault, "Allowed", "Cost"), { recursive: true });
    const j = openJournal({ root: journalRoot, vault, syncRoots: [] });
    try {
      for (let index = 0; index < notes; index++) {
        const relative = `Allowed/Cost/${index}.md`, bytes = Buffer.from(`Agent creation ${index}.\n`);
        await writeFile(path.join(vault, relative), bytes);
        j.preparePublication({ planId: "plan-cost-" + index, vaultId: vaultIdFor(vault), path: relative, bytes, sha256: hashOf(bytes), baseSha256: null, observedMs: Date.now() });
        j.confirmPublication({ planId: "plan-cost-" + index, bytes });
      }
    } finally { j.close(); }
    // A process of its own: the configuration is read once, at import.
    const probe = path.join(scratch, "cost-probe.mjs");
    await writeFile(probe, `import { createHook } from "node:async_hooks";
const now = Date.now.bind(Date); Date.now = () => now() + 10_000;
// The reconciliation pauses once a turn has lasted long enough: a clock of its own, whatever the speed of the machine.
let clock = 0; performance.now = () => clock += 5;
const { reconcileServerCreations } = await import(${JSON.stringify(new URL("../dist/services/operations/publicationJournalTrial.js", import.meta.url).href)});
let requests = 0, turns = 0, running = true;
const turn = () => { turns++; if (running) setImmediate(turn); };
createHook({ init(id, type) { if (type === "FSREQPROMISE") requests++; } }).enable();
setImmediate(turn);
const result = await reconcileServerCreations("startup");
running = false;
console.log("PROBE " + JSON.stringify({ requests, turns, done: result.done, unread: result.unread }));
process.exit(0);
`);
    const { stdout } = await promisify(execFile)(process.execPath, [probe], { env: { ...process.env, MCP_TRANSPORT_TYPE: "stdio" }, maxBuffer: 1 << 26 });
    const seen = JSON.parse(/^PROBE (.*)$/m.exec(stdout)[1]);
    assert.deepEqual([seen.done, seen.unread], [true, 0], JSON.stringify(seen));
    assert.ok(seen.requests < notes, `${seen.requests} thread-pool requests for ${notes} notes`);
    assert.ok(seen.turns > 1, "the server's event loop ran during the reconciliation");
  });

  // One invariant for the whole family: the bytes that enter the journal come from the file the kernel resolves, once
  // open, as exactly the note's real path in the vault. Two substitutions in a row (the double substitution: a symlink at
  // one step, a regular file at the next, the symlink again at the open) or a hard link sharing a file out of the vault
  // must leave the note unread with its reason, and never put the outside bytes into the journal.
  await checkOnLinux("M13 a symlink and a regular file swapped at each step, or a hard link out of the vault, never journal the outside bytes", async () => {
    const leaks = [];
    const hardTarget = path.join(outside, "hard-target.md");
    await writeFile(hardTarget, secret);
    for (const [label, relative, start] of [
      ["double-from-link", "Allowed/DoubleLink.md", "link"],
      ["double-from-file", "Allowed/DoubleFile.md", "file"],
      ["hard-link", "Allowed/HardLink.md", "hard"],
    ]) {
      const note = await createdNote(label, relative, "Agent creation " + label + ".\n");
      await rm(note.file);
      if (start === "link") await symlink(path.join(outside, "target.md"), note.file);
      else if (start === "hard") await link(hardTarget, note.file);
      else await writeFile(note.file, "Regular file in the vault.\n");
      const mark = path.join(scratch, "swapped-" + label), arm = path.join(scratch, "arm-" + label);
      const swaps = start === "hard" ? {} : { SJ_SWAP_FILE: note.file, SJ_SWAP_AFTER: "each", SJ_SWAP_ACTION: "toggle",
        SJ_SWAP_TARGET: path.join(outside, "target.md"), SJ_SWAP_MARK: mark, SJ_SWAP_ARM: arm };
      const instance = await server(preloaded({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: note.root, ...PAST_WINDOW, ...swaps }));
      let last;
      try {
        await writeFile(arm, "");
        last = await reconcileNow(instance);
      } finally { await instance.close(); }
      const steps = start === "hard" ? "static hard link" : (await readFile(mark, "utf8")).split("\n").join(" | ");
      console.log(`  M13 ${label}: ${steps}; unread ${last.unread} ${JSON.stringify(last.skipped ?? null)}`);
      if (start !== "hard") assert.ok(steps.length > 0, label + ": the guarded read reached the note (a swap, or its open refused)");
      const leaked = (await journaled(note)).filter(entry => entry.sha256 === sha(secret));
      if (leaked.length) leaks.push(label + " (" + leaked.map(entry => entry.text.trim()).join("|") + ")");
      else assert.equal(last.unread, 1, label + ": the note is left unread " + JSON.stringify(last));
    }
    assert.deepEqual(leaks, [], "the outside bytes were read back from the journal");
  });

  // A watched note no run can read is not verified. That must be named, survive the process that saw it, stay apart from
  // the losses, and end only when a run reads the note again or finds it absent.
  await checkOnLinux("M14 a watched note that stays unreadable is named across restarts, until it is read again, found absent or no longer watched", async () => {
    const add = (name, content = "Agent creation " + name + ".\n") => createdNote("unread-" + name, `Allowed/Unread/${name}.md`, content, "unread");
    const healthy = await add("Healthy"), folder = await add("Folder"), linked = await add("Linked"), hard = await add("Hard");
    const elsewhere = path.join(outside, "unread-target.md");
    await writeFile(elsewhere, secret);
    for (const note of [folder, linked, hard]) await rm(note.file);
    await mkdir(folder.file);
    await symlink(elsewhere, linked.file);
    await link(elsewhere, hard.file);
    // A plan this journal holds unsettled is watched too, until a server abandons it.
    const dropped = "Allowed/Unread/Dropped.md", droppedPlan = "unread-dropped";
    const inJournal = act => { const journal = openJournal({ root: healthy.root, vault, syncRoots: [] }); try { act(journal); } finally { journal.close(); } };
    inJournal(journal => journal.preparePublication({ planId: droppedPlan, path: dropped, bytes: Buffer.from("Never written.\n") }));
    await mkdir(path.join(vault, dropped));
    const settings = preloaded({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: healthy.root, ...PAST_WINDOW });
    const unreadOf = async instance => (await call(instance, {})).body.unreadNotes;
    const first = await server(settings);
    try {
      const last = await reconcileNow(first);
      assert.deepEqual(last.unreadPaths?.toSorted((a, b) => a.path < b.path ? -1 : 1), [
        { path: dropped, reason: "not-regular-file" }, { path: folder.relative, reason: "not-regular-file" }, { path: hard.relative, reason: "link-count" },
        { path: linked.relative, reason: "identity-mismatch" }]);
      const { body } = await call(first, {});
      assert.deepEqual([body.unreadNotes.total, body.unreadNotes.paths], [4, [dropped, folder.relative, hard.relative, linked.relative]]);
      assert.deepEqual(body.losses, [], "not verified is not lost");
    } finally { await first.close(); }
    // No server runs: the journal itself still names them.
    const reader = openAlertReader(healthy.directory);
    try { assert.equal(reader.unreadNotes().length, 4); } finally { reader.close(); }
    await rm(linked.file);
    await writeFile(linked.file, "Agent creation Linked.\n");      // the note is back
    await rm(folder.file, { recursive: true });                     // the note is gone
    inJournal(journal => journal.abandonPublication({ planId: droppedPlan }));   // still a folder, no longer watched
    const second = await server(settings);
    try {
      await reconcileNow(second);
      const unread = await unreadOf(second);
      assert.deepEqual([unread.total, unread.paths], [1, [hard.relative]]);
      assert.deepEqual([(await openLossesOf(second, linked.relative)).length, (await openLossesOf(second, folder.relative)).length], [0, 1]);
    } finally { await second.close(); }
  });
} finally {
  const failed = outcomes.filter(item => !item.ok);
  console.log(`\n${outcomes.length - failed.length}/${outcomes.length} passed on ${process.platform}${failed.length ? "; failed: " + failed.map(item => item.name.split(" ")[0]).join(", ") : ""}${skippedOffLinux.length ? "; skipped off Linux: " + skippedOffLinux.join(", ") : ""}`);
  if (process.env.MCP_TEST_KEEP_STATE !== "1") await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  else console.log("kept " + scratch);
  if (failed.length) process.exitCode = 1;
}
