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

import { pathToFileURL as toUrl } from "node:url";
import { lstat, readlink, utimes } from "node:fs/promises";
const secret = "Synthetic private bytes living outside the vault.\n";
const outside = path.join(scratch, "outside"); await mkdir(outside, { recursive: true });
await writeFile(path.join(outside, "target.md"), secret);
const old = new Date(Date.now() - 3600_000); await utimes(path.join(outside, "target.md"), old, old);
await mkdir(path.join(vault, "Allowed"), { recursive: true }); await mkdir(path.join(vault, ".obsidian"), { recursive: true });
await writeFile(path.join(vault, ".obsidian/community-plugins.json"), "[]");
await mkdir(staging, { recursive: true }); await freshReceipt();
const preload = path.join(scratch, "probe-preload.mjs");
await writeFile(preload, `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const fs = require("node:fs"), fsp = require("node:fs/promises");
const shift = Number(process.env.SJ_CLOCK_SHIFT_MS) || 0;
if (shift) { const now = Date.now.bind(Date); Date.now = () => now() + shift; }
const file = process.env.SJ_FILE, target = process.env.SJ_TARGET, mode = process.env.SJ_MODE;
let step = 0; const log = [];
const armed = () => fs.existsSync(process.env.SJ_ARM);
const rs = fsp.realpath, st = fsp.stat;
if (mode === "double") {
  fsp.stat = async function (n, ...r) { const out = await st.call(this, n, ...r);
    if (step === 0 && String(n) === file && armed()) { step = 1; fs.rmSync(file); fs.writeFileSync(file, "regular file in the vault\\n"); log.push("after stat: symlink replaced by a regular file"); }
    return out; };
  fsp.realpath = async function (n, ...r) { const out = await rs.call(this, n, ...r);
    if (step === 1 && String(n) === file) { step = 2; fs.rmSync(file); fs.symlinkSync(target, file); log.push("after realpath: regular file replaced by the symlink again"); fs.writeFileSync(process.env.SJ_MARK, log.join("\\n")); }
    return out; };
}`);
const preloaded = extra => ({ ...extra, NODE_OPTIONS: [inherited.NODE_OPTIONS, "--import=" + toUrl(preload).href].filter(Boolean).join(" ") });
const journaled = (directory, relative) => { const reader = openReader(directory); try { return [...reader.entries({ path: relative })].map(e => ({ sha256: e.sha256, text: reader.restore(e.sha256)?.toString() })); } finally { reader.close(); } };
let n = 0;
async function trigger(instance) {
  await freshReceipt(); n++;
  await instance.client.callTool({ name: "obsidian_note_create_plan", arguments: { path: `Allowed/Trigger-${n}.md`, idempotencyKey: `t-${process.pid}-${n}`, content: "T\n" } });
  return (await call(instance, { state: "open" })).body.serverReconciliation.last;
}
async function created(label, relative, content) {
  const file = path.join(vault, relative); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, content);
  const root = path.join(scratch, "r3-" + label); const bytes = Buffer.from(content);
  const j = openJournal({ root, vault, syncRoots: [] });
  try { j.preparePublication({ planId: "plan-" + label, vaultId: vaultIdFor(vault), path: relative, bytes, sha256: hashOf(bytes), baseSha256: null, observedMs: Date.now() });
    assert.equal(j.confirmPublication({ planId: "plan-" + label, bytes }).state, "published"); return { root, file, relative, directory: j.directory }; } finally { j.close(); }
}
const results = {};
try {
  // Probe 1 (server): two substitutions, symlink present at the check, regular file at the real-path control, symlink again at the open.
  const note = await created("double", "Allowed/Double.md", "Agent creation double.\n");
  await rm(note.file); await symlink(path.join(outside, "target.md"), note.file); // symlink already present when the check is taken
  const mark = path.join(scratch, "double-mark"), arm = path.join(scratch, "double-arm");
  const instance = await server(preloaded({ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: note.root, SJ_CLOCK_SHIFT_MS: "10000",
    SJ_FILE: note.file, SJ_TARGET: path.join(outside, "target.md"), SJ_MODE: "double", SJ_MARK: mark, SJ_ARM: arm }));
  let last;
  try { await writeFile(arm, ""); last = await trigger(instance); } finally { await instance.close(); }
  const fired = await readFile(mark, "utf8").catch(() => "NOT FIRED");
  const entries = journaled(note.directory, note.relative);
  results.doubleSubstitution = { fired, last, leaked: entries.filter(e => e.sha256 === sha(secret)).map(e => e.text.trim()), entries: entries.length };
} finally {
  console.log(JSON.stringify(results, null, 1));
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}
