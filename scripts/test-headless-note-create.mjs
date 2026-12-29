import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

// Creation of new notes without Obsidian, on synthetic vaults only.
//   node scripts/test-headless-note-create.mjs [--only=a,b] [--scratch=<parent directory>] [--linux-mount]
// The suite starts the real server over MCP stdio. Every server process and
// write worker runs under a system-call audit: no vault path may be removed,
// renamed, truncated, created or opened for writing, except the one link from
// the private staging file to the new note.
const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = argument("only")?.split(",");
const wanted = name => !only || only.includes(name);
const linuxMount = process.argv.includes("--linux-mount");

const scratch = await realpath(await mkdtemp(path.join(argument("scratch") ?? process.env.OPTIMIKE_TEST_SCRATCH ?? os.tmpdir(), "note-create-")));
const crossSecond = process.argv.includes("--cross-second");
// Test-only clock for --cross-second: Date.now is the real time plus the offset of clock.json, read at each call.
const CLOCK = `import fs from "node:fs";
const real = Date.now.bind(Date), read = fs.readFileSync.bind(fs), file = process.env.OPTIMIKE_TEST_CLOCK_CONTROL;
Date.now = () => { let offset = 0; try { offset = JSON.parse(read(file, "utf8")).offset ?? 0; } catch {} return real() + offset; };
`;
let clockOffset = 0;
const realNow = Date.now.bind(Date);
if (crossSecond) Date.now = () => realNow() + clockOffset;
const advanceClock = async ms => {
  clockOffset += ms;
  await writeFile(path.join(scratch, "clock.json"), JSON.stringify({ offset: clockOffset }));
};
const state = path.join(scratch, "state");
process.env.LOCALAPPDATA = state;
process.env.XDG_STATE_HOME = state;
process.env.OPTIMIKE_TEST_HEADLESS_LOCK_ROOT = path.join(scratch, "lock-root");
process.env.NODE_ENV = "test";
const { Client } = await import("@modelcontextprotocol/client");
const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
const { syncVaultBinding } = await import("../dist/services/syncVaultBinding.js");
const { createFilesystemWriteAuthority, defaultFilesystemAuthorityStateDirectory } = await import("../dist/services/operations/headlessWriteAuthority.js");
const { undatedSha256 } = await import("../dist/services/operations/filesystemDatePolicy.js");
const { operationDigest } = await import("../dist/services/operations/contract.js");
/** The date fields of this suite's date policy (data.json below). */
const DATE_KEYS = { keys: ["created_at", "updated_at"] };

const vault = path.join(scratch, "vault");
const staging = path.join(scratch, "staging");
const receipt = path.join(scratch, "receipt.json");
const auditLog = path.join(scratch, "audit.jsonl");
const faults = path.join(scratch, "faults");
const repository = fileURLToPath(new URL("..", import.meta.url));
const entry = path.join(repository, "dist", "index.js");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const windows = process.platform === "win32";
let sequence = 0;
const key = label => `create-${label}-${process.pid}-${++sequence}`;
const auditRoots = [vault];
const outcomes = [];

const env = () => ({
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
  MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS: "1000",
  MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off", MCP_TOOL_PROFILE: "full",
  MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "error", SEMANTIC_SEARCH_PREWARM: "false",
  LOCALAPPDATA: state, XDG_STATE_HOME: state, OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: path.join(scratch, "lock-root"), TMP: scratch, TEMP: scratch, TMPDIR: scratch,
  AUDIT_LOG: auditLog, AUDIT_ROOTS: JSON.stringify(auditRoots), AUDIT_STAGING: staging, FAULT_DIR: faults,
  ...(crossSecond ? { OPTIMIKE_TEST_CLOCK_CONTROL: path.join(scratch, "clock.json") } : {}),
  NODE_OPTIONS: [process.env.NODE_OPTIONS,
    ...(crossSecond ? ["--import=" + pathToFileURL(path.join(scratch, "clock.mjs")).href] : []),
    "--import=" + pathToFileURL(path.join(scratch, "fault.mjs")).href,
    "--import=" + pathToFileURL(path.join(scratch, "audit.mjs")).href].filter(Boolean).join(" "),
});

// Loaded first: test faults inside the worker. Its writes stand for another
// process, so it uses the functions captured before the audit wraps them.
const FAULT = String.raw`
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
const read = fs.readFileSync, remove = fs.unlinkSync;
// Another process, without this preload or the audit, takes the name.
const write = (to, text) => spawnSync(process.execPath, ["-e", "require('fs').writeFileSync(process.argv[1], process.argv[2], { flag: 'wx' })", to, text],
  { env: { ...process.env, NODE_OPTIONS: "" } });
const dir = process.env.FAULT_DIR;
const take = name => { try { const value = read(path.join(dir, name), "utf8"); remove(path.join(dir, name)); return value; } catch { return undefined; } };
const peek = name => { try { return read(path.join(dir, name), "utf8"); } catch { return undefined; } };
// The write worker (forked by the server): faults that stand for another process acting between the
// server's admission and the worker's own checks.
const worker = /headlessWriteAuthorityWorker\.js$/.test(process.argv[1] ?? "");
if (dir) {
  const link = fs.promises.link;
  fs.promises.link = async (from, to) => {
    const competitor = take("eexist");
    if (competitor !== undefined) write(String(to), competitor);
    return link(from, to);
  };
  const unlink = fs.promises.unlink;
  fs.promises.unlink = async filename => {
    const linkSpec = peek("link-before-unlink");
    if (linkSpec) {
      const { from, to } = JSON.parse(linkSpec);
      if (path.resolve(String(filename)) === path.resolve(from)) {
        take("link-before-unlink");
        fs.linkSync(from, to);
      }
    }
    const code = peek("unlink-error");
    if (code && path.resolve(String(filename)).startsWith(path.resolve(process.env.AUDIT_STAGING) + path.sep)) {
      throw Object.assign(new Error(code + ": injected"), { code });
    }
    return unlink(filename);
  };
  const readdir = fs.promises.readdir;
  fs.promises.readdir = async (directory, ...rest) => {
    const enoent = peek("readdir-enoent");
    if (enoent && path.resolve(String(directory)) === path.resolve(enoent)) {
      take("readdir-enoent");
      throw Object.assign(new Error("ENOENT: injected"), { code: "ENOENT" });
    }
    const competitor = worker && peek("readdir-competitor");
    if (competitor) {
      const spec = JSON.parse(competitor);
      if (path.resolve(String(directory)) === path.resolve(spec.dir)) { take("readdir-competitor"); write(spec.to, spec.text); }
    }
    // Stands for a vault walk that misses a directory, as an entry moved
    // concurrently between two directories is missed (A4): an empty listing.
    const hidden = peek("readdir-hide");
    if (hidden && path.resolve(String(directory)) === path.resolve(hidden)) return [];
    const blocked = peek("readdir-error");
    if (blocked && path.resolve(String(directory)) === path.resolve(blocked)) throw Object.assign(new Error("EACCES: injected"), { code: "EACCES" });
    return readdir(directory, ...rest);
  };
  syncBuiltinESMExports();
}
`;

// Loaded last, by the NODE_ENV=production servers of the r3-production checks only (the product's test seams are
// inert there). The account-wide lock root (os.userInfo().homedir) stays in the scratch directory; and, when armed
// with a vault path, the write worker is killed just after it linked that note, before it removes its private file,
// so the server never receives its answer (as at the worker's after_verdict point, under production).
const PRODUCTION = String.raw`
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
const home = process.env.R3_PRODUCTION_HOME;
if (home) {
  const userInfo = os.userInfo;
  os.userInfo = (...args) => ({ ...userInfo(...args), homedir: home });
  os.homedir = () => home;
}
const target = process.env.R3_PRODUCTION_STOP_AFTER_LINK;
if (target && /headlessWriteAuthorityWorker\.js$/.test(process.argv[1] ?? "")) {
  let linked = false;
  const link = fs.promises.link, unlink = fs.promises.unlink;
  fs.promises.link = async (from, to) => {
    const done = await link(from, to);
    if (path.resolve(String(to)) === path.resolve(target)) linked = true;
    return done;
  };
  fs.promises.unlink = async filename => {
    if (linked && path.resolve(String(filename)).startsWith(path.resolve(process.env.AUDIT_STAGING) + path.sep)) process.kill(process.pid, "SIGKILL");
    return unlink(filename);
  };
}
syncBuiltinESMExports();
`;

// Loaded second: records every mutating call that names a vault path.
const AUDIT = String.raw`
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncBuiltinESMExports } from "node:module";
const append = fs.appendFileSync;
const win = process.platform === "win32";
const roots = JSON.parse(process.env.AUDIT_ROOTS || "[]");
const fold = value => win ? value.toLowerCase() : value;
const resolved = value => {
  if (value instanceof URL) value = fileURLToPath(value);
  else if (Buffer.isBuffer(value)) value = value.toString();
  return typeof value === "string" ? fold(path.resolve(value)) : undefined;
};
const inVault = value => {
  const name = resolved(value);
  return name !== undefined && roots.some(root => { const r = fold(path.resolve(root)); return name === r || name.startsWith(r + path.sep); });
};
const record = (op, args) => append(process.env.AUDIT_LOG, JSON.stringify({ pid: process.pid,
  worker: Boolean(process.argv[1]?.endsWith("headlessWriteAuthorityWorker.js")), op,
  args: args.map(value => value instanceof URL ? fileURLToPath(value) : typeof value === "string" || Buffer.isBuffer(value) ? String(value) : typeof value) }) + "\n");
const c = fs.constants;
const writes = flags => flags === undefined || flags === null ? false
  : typeof flags === "number" ? (flags & (c.O_WRONLY | c.O_RDWR | c.O_CREAT | c.O_TRUNC | c.O_APPEND)) !== 0
  : /[wax+]/u.test(String(flags));
// Positions of the path arguments each operation changes.
const changes = {
  unlink: [0], rmdir: [0], rm: [0], truncate: [0], mkdir: [0], mkdtemp: [0], utimes: [0], lutimes: [0],
  chmod: [0], lchmod: [0], chown: [0], lchown: [0], writeFile: [0], appendFile: [0],
  rename: [0, 1], copyFile: [1], cp: [1], symlink: [1], link: [0, 1],
};
const touched = (op, args) => {
  if (op === "open") return inVault(args[0]) && writes(args[1]);
  if (op === "createWriteStream") return inVault(args[0]);
  return changes[op].some(index => inVault(args[index]));
};
const wrap = (owner, name, op) => {
  const original = owner?.[name];
  if (typeof original !== "function") return;
  owner[name] = function (...args) {
    if (touched(op, args)) record(op, args);
    return original.apply(this, args);
  };
};
if (process.env.AUDIT_LOG) {
  for (const op of [...Object.keys(changes), "open"]) {
    wrap(fs, op, op); wrap(fs, op + "Sync", op); wrap(fs.promises, op, op);
  }
  wrap(fs, "createWriteStream", "createWriteStream");
  syncBuiltinESMExports();
}
`;

async function server(overrides = {}) {
  let diagnostics = "";
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: scratch,
    env: { ...process.env, ...env(), ...overrides }, stderr: "pipe" });
  transport.stderr?.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-16384); });
  const client = new Client({ name: "synthetic-note-create", version: "1" });
  await client.connect(transport);
  return { client, diagnostics: () => diagnostics, close: async () => { await client.close().catch(() => {}); } };
}

/** A server that must refuse to start: its exit status and output. */
function startup(overrides) {
  const probe = spawnSync(process.execPath, [entry], { cwd: scratch, input: "", encoding: "utf8", timeout: 60_000,
    env: { ...process.env, ...env(), ...overrides } });
  return { status: probe.status, output: probe.stdout + probe.stderr };
}

async function call(instance, name, args) {
  const result = await instance.client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? "";
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { error: Boolean(result.isError), body };
}

const names = async instance => new Set((await instance.client.listTools()).tools.map(item => item.name));
// --cross-second: a controlled clock, never a wait (docs/testing.md rule 6). Before the first apply of a plan, the clock
// of this process, of the servers and of their workers (clock.mjs, loaded first) moves one second ahead, so the
// dates the application sets can never fall in the second of the plan's preview (they take the application's time).
const plannedRefs = new Set();
const plan = async (instance, relative, idempotencyKey, content = "New note.\n") => {
  const result = await call(instance, "obsidian_note_create_plan", { path: relative, idempotencyKey, content });
  if (result.body?.planRef) plannedRefs.add(result.body.planRef);
  return result;
};
const apply = async (instance, planned, idempotencyKey, extra = {}) => {
  if (crossSecond && plannedRefs.delete(planned.planRef)) await advanceClock(1_000);
  return call(instance, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey, ...extra });
};
const status = (instance, planned) => call(instance, "obsidian_note_create_status", { planRef: planned.planRef });
const reasonOf = result => result.body?.refusal?.reasonCode ?? result.body?.error?.details?.reasonCode;

async function freshReceipt(overrides = {}) {
  const now = Date.now();
  const iso = epoch => new Date(epoch).toISOString();
  await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(now - 1_000), state: "ok",
    lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) }, ...overrides }));
}

async function inventory(relative = "") {
  const filename = path.join(vault, relative);
  const entry = await lstat(filename, { bigint: true });
  if (entry.isDirectory()) {
    const entries = [[relative + "/", "directory", String(entry.ino)]];
    for (const name of (await readdir(filename)).sort()) entries.push(...await inventory(relative ? relative + "/" + name : name));
    return entries;
  }
  return [[relative, entry.isFile() ? sha(await readFile(filename)) : "special", String(entry.ino), String(entry.nlink), String(entry.mtimeNs)]];
}

async function residue() {
  const found = [];
  const walk = async directory => {
    for (const item of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (item.isDirectory()) await walk(path.join(directory, item.name));
      else found.push(path.relative(staging, path.join(directory, item.name)));
    }
  };
  await walk(staging);
  return found;
}

let authority;
function creations() {
  authority ??= createFilesystemWriteAuthority(vault, defaultFilesystemAuthorityStateDirectory());
  const db = new DatabaseSync(authority.journal, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  try { return db.prepare("SELECT id, path, state, verdict, reason, stage_name FROM headless_note_creations ORDER BY created_at").all(); }
  finally { db.close(); }
}

/** The bytes a creation's worker dated under the vault lock, before any effect (read only): from the plan once committed
 * (its receipt comes from the effect), otherwise from the worker's journal. The plan's own `expectedContentSha256` is only
 * a preview. `undatedSha256` is the seal's digest of the content without the date lines. */
function recorded(planned) {
  authority ??= createFilesystemWriteAuthority(vault, defaultFilesystemAuthorityStateDirectory());
  const db = new DatabaseSync(authority.journal + ".markdown-plans", { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  let row;
  try {
    row = JSON.parse(db.prepare("SELECT payload_json FROM obsidian_note_replace_plans WHERE operation_id = ?")
      .get(planned.planRef.split(":").at(-1)).payload_json);
  } finally { db.close(); }
  if (row.headlessDates) {
    assert.equal(row.headlessDates.dateRewrite.resultSha256, row.afterSha256);
    return { sha256: row.afterSha256, undatedSha256: row.headlessMarkdown.undatedSha256 };
  }
  const worker = new DatabaseSync(authority.journal, { readOnly: true });
  let stamp;
  try {
    stamp = worker.prepare("SELECT stamp FROM headless_applied_dates WHERE id = ?")
      .get(operationDigest({ headlessNoteCreate: row.operationId, binding: authority.binding }))?.stamp;
  } finally { worker.close(); }
  assert.ok(stamp, "the worker recorded the bytes it dated before any effect");
  return { sha256: JSON.parse(stamp).sha256, undatedSha256: row.headlessMarkdown.undatedSha256 };
}
/** Published bytes: exactly those recorded before the effect, and the sealed plan outside the date lines. */
function published(planned, content) {
  assert.ok(content, "the note exists");
  const { sha256, undatedSha256: sealed } = recorded(planned);
  assert.equal(sha(content), sha256, "the bytes recorded before the effect");
  assert.equal(undatedSha256(DATE_KEYS, content.toString("utf8")), sealed, "the sealed plan outside the date lines");
  return sha256;
}

async function bytes(relative) {
  try { return await readFile(path.join(vault, relative)); } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * A check that cannot test its property here calls `skip(reason)` and returns:
 * it is counted as skipped, never as passed.
 */
let skippedBecause;
const skip = reason => { skippedBecause = reason; console.log("SKIP " + reason); };
/** A part of a check that cannot run here: the check still passes on the rest, and the last line names the part. */
const partlySkipped = [];
const skipPart = reason => { partlySkipped.push(reason); console.log("SKIP (part of this check) " + reason); };

async function check(name, run) {
  skippedBecause = undefined;
  try {
    await run();
    const skipped = skippedBecause !== undefined;
    outcomes.push({ name, ok: true, skipped });
    console.log((skipped ? "SKIPPED " : "PASS ") + name);
  }
  catch (error) {
    outcomes.push({ name, ok: false, detail: error.stack ?? String(error) });
    console.log("FAIL " + name + "\n" + (error.stack ?? error));
    process.exitCode = 1;
  }
}

const committedCreation = async (instance, relative, content) => {
  const id = key("ok");
  const planned = (await plan(instance, relative, id, content)).body;
  assert.ok(planned.planRef && planned.applyAllowed, JSON.stringify(planned));
  const applied = (await apply(instance, planned, id)).body;
  return { planned, applied, id };
};

/**
 * Plan with a healthy server, then apply with a server whose worker stops at
 * `point`. With `whole`, the server stops with it, as on a power loss; the
 * journal lease then expires before the next server starts.
 */
async function interrupted(point, relative, whole = true, content = "Interrupted note.\n") {
  await freshReceipt();
  const planner = await server();
  const id = key(point);
  let planned;
  try { planned = (await plan(planner, relative, id, content)).body; } finally { await planner.close(); }
  assert.ok(planned.planRef, JSON.stringify(planned));
  const crashing = await server({ OPTIMIKE_TEST_HEADLESS_CREATE_CRASH: point, OPTIMIKE_TEST_HEADLESS_CREATE_CRASH_SERVER: whole ? "1" : "" });
  let first;
  try { first = await apply(crashing, planned, id).then(result => result.body, error => ({ crashed: String(error) })); }
  finally { await crashing.close(); }
  await delay(1_200);
  return { planned, id, first };
}

/**
 * Apply with a worker paused at `point` while `during` stands for another
 * process; then the apply result and a later status.
 */
async function paused(point, relative, during, content = "Paused note.\n") {
  await freshReceipt();
  const marker = path.join(scratch, `pause-${++sequence}.marker`);
  const instance = await server({ OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE: point + ":" + marker });
  try {
    const id = key(point);
    const planned = (await plan(instance, relative, id, content)).body;
    assert.ok(planned.planRef, JSON.stringify(planned));
    const applying = apply(instance, planned, id);
    // A failed step below closes the server: its error is the one reported.
    applying.catch(() => {});
    for (let wait = 0; !existsSync(marker); wait++) { assert.ok(wait < 1_500, "the creation reached " + point); await delay(20); }
    await during();
    await unlink(marker);
    const applied = (await applying).body;
    return { planned, applied, settled: (await status(instance, planned)).body };
  } finally { await rm(marker, { force: true }); await instance.close(); }
}

async function settleWithFreshServer(planned) {
  const instance = await server();
  try {
    const first = (await status(instance, planned)).body;
    const second = (await status(instance, planned)).body;
    return { first, second };
  } finally { await instance.close(); }
}

const TABLE = {
  before_intent: { outcome: "rejected", reason: "publication_not_started", note: false },
  // Stopped before the private file's identity was recorded: the server cannot
  // prove where that file is, so it never answers "not published" (A4).
  after_intent: { outcome: "failed", reason: "publication_private_file_unidentified", note: false },
  stage_partial: { outcome: "rejected", reason: "publication_not_started", note: false },
  before_link: { outcome: "rejected", reason: "publication_not_started", note: false },
  linking_recorded: { outcome: "failed", reason: "publication_unconfirmed", note: false },
  after_link: { outcome: "committed", note: true },
  after_verdict: { outcome: "committed", note: true },
  after_cleanup: { outcome: "committed", note: true },
};

try {
  await mkdir(faults, { recursive: true });
  await mkdir(staging, { recursive: true });
  await writeFile(path.join(scratch, "fault.mjs"), FAULT);
  if (crossSecond) { await writeFile(path.join(scratch, "clock.mjs"), CLOCK); await advanceClock(0); }
  await writeFile(path.join(scratch, "audit.mjs"), AUDIT);
  await writeFile(auditLog, "");
  await mkdir(path.join(vault, ".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
  for (const dir of ["Allowed/Sub", "Allowed-old", "Outside", "Backup"]) await mkdir(path.join(vault, dir), { recursive: true });
  await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify({
    enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
    dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "", hashTrackingMode: "both" }));
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  await writeFile(path.join(vault, "Allowed/Existing.md"), "Existing.\n");
  await freshReceipt();

  if (wanted("r3-integration") || wanted("r3-refusal") || wanted("r3-production")) {
    const r3Plugin = fileURLToPath(new URL("../plugins/optimike-save-journal/", import.meta.url));
    const { createRequire } = await import("node:module");
    const localRequire = createRequire(import.meta.url);
    const { openJournal, DB_NAME: r3DbName } = localRequire(path.join(r3Plugin, "store.cjs"));
    const { openReader } = localRequire(path.join(r3Plugin, "reader.cjs"));
    const r3Root = path.join(scratch, "r3");
    await mkdir(r3Root, {recursive:true});
    // The server reaches the save journal by the production variable (this repository's store, root given here).
    // --r3-via=test-module replays the earlier test-only path (OPTIMIKE_TEST_R3_MODULE and _ROOT) instead.
    const viaTestModule = argument("r3-via") === "test-module";
    const rootKey = viaTestModule ? "OPTIMIKE_TEST_R3_ROOT" : "OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR";
    const settings = { ...(viaTestModule ? { OPTIMIKE_TEST_R3_MODULE:path.join(r3Plugin,"store.cjs") } : {}), [rootKey]:r3Root };
    const operationId = planned => planned.planRef.split(":").at(-1);
    const r3State = planned => {
      const j = openJournal({root:r3Root,vault,syncRoots:[]});
      try {
        const state = j.preparedStatus(operationId(planned));
        const reader = openReader(j.directory);
        try { return { ...state, restoredSha256: sha(reader.restore(state.sha256)) }; }
        finally { reader.close(); }
      } finally { j.close(); }
    };
    const linksFor = relative => readFileSync(auditLog,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
      .filter(row=>row.op==="link" && row.args[1]===path.join(vault,relative)).length;
    const clockFile = path.join(scratch,"advance-clock.mjs");
    await writeFile(clockFile,"const before=Date.now.bind(Date);Date.now=()=>before()+60000;\n");
    const recovered = () => server({...settings,NODE_OPTIONS:env().NODE_OPTIONS+" --import="+pathToFileURL(clockFile).href});
    // The save journal's guarded read of a note needs Linux (publicationJournalTrial.ts, guardedRead; documented in
    // docs/headless-server-profile.md). Elsewhere the identity of the opened file cannot be checked, so every watched note is
    // skipped (identity-unavailable) and a publication is never confirmed. That closure is what these cases verify there:
    // outcome_unknown (save_journal_publication_pending), the creation written once, the journal's copy still "prepared".
    const confirmsHere = process.platform === "linux";
    const pending = answer => {
      assert.notEqual(answer?.outcome, "committed", JSON.stringify(answer));
      assert.equal(answer?.outcome, "outcome_unknown", JSON.stringify(answer));
      assert.equal(answer.refusal?.reasonCode, "save_journal_publication_pending", JSON.stringify(answer));
      assert.equal(answer.refusal?.mutationMayHaveApplied, true, JSON.stringify(answer));
    };
    /** Linux: the answer is committed and the journal publishes. Elsewhere: the documented closure. Returns the journal's state. */
    const settledHere = answer => {
      if (confirmsHere) { assert.equal(answer?.outcome, "committed", JSON.stringify(answer)); return "published"; }
      pending(answer); return "prepared";
    };
    if (wanted("r3-integration")) await check("R3 actual MCP: durable prepared copy exists before any vault effect; a worker stopped there is refused under the lock", async()=>{
      await freshReceipt();
      const instance = await server({...settings,OPTIMIKE_TEST_R3_CRASH:"after_prepare"});
      const id=key("r3-before"), relative="Allowed/R3-before.md";
      let planned;
      try {
        planned=(await plan(instance,relative,id,"Prepared before any effect.\n")).body;
        assert.ok(planned.planRef,JSON.stringify(planned));
        // The worker dated the bytes and the save journal kept them, then the worker died before its intent.
        const first=(await apply(instance,planned,id)).body;
        assert.equal(first.outcome,"outcome_unknown",JSON.stringify(first));
        assert.equal(first.refusal?.mutationMayHaveApplied,true);
      } finally { await instance.close(); }
      assert.equal(await bytes(relative),undefined);
      const saved=r3State(planned);
      assert.equal(saved.state,"prepared");assert.equal(saved.copy,"intact");
      assert.equal(linksFor(relative),0);
      const resumed=await server(settings);
      try {
        // A plan is dated once: the worker proves under the lock that nothing was linked, and the plan is refused.
        const answer=(await apply(resumed,planned,id)).body;
        assert.equal(answer.outcome,"rejected",JSON.stringify(answer));
        assert.equal(answer.refusal?.mutationMayHaveApplied,false);
        const abandoned=r3State(planned);
        assert.ok(abandoned.abandonedAt,"the dated copy is abandoned, never published");
        assert.equal(abandoned.restoredSha256,saved.restoredSha256,"and stays restorable");
        assert.equal(await bytes(relative),undefined);assert.equal(linksFor(relative),0);
        const again=(await apply(resumed,planned,id)).body;
        assert.equal(again.outcome,"rejected","never published later with the stopped worker's dates");
        // Planned again, the creation is dated and published by the worker that writes.
        await freshReceipt();
        const id2=key("r3-before-again");
        const replanned=(await plan(resumed,relative,id2,"Prepared before any effect.\n")).body;
        assert.ok(replanned.planRef,JSON.stringify(replanned));
        const answer2=(await apply(resumed,replanned,id2)).body;
        assert.equal(r3State(replanned).state,settledHere(answer2));
        if (confirmsHere) {
          // The receipt names the kept copy: its plan and the exact bytes' SHA-256.
          const kept=(await status(resumed,replanned)).body.effectProof?.details;
          assert.equal(kept?.saveJournalPlanId,operationId(replanned),JSON.stringify(kept));
          assert.equal(kept?.saveJournalSha256,recorded(replanned).sha256,JSON.stringify(kept));
        } else pending((await status(resumed,replanned)).body);
        published(replanned,await bytes(relative));
        assert.equal(linksFor(relative),1);
      } finally { await resumed.close(); }
    });
    // I1: a worker stopped after the save journal kept its dated copy, then the journal saturates. A plan is dated once:
    // the apply sent again is refused under the lock, the stopped worker's dates are never published, and a new plan
    // meets the full journal's honest refusal. Nothing is written.
    if (wanted("r3-integration")) await check("R3 actual MCP: I1, a stopped dated creation is refused and never replayed with its dates, even when the journal saturates",async()=>{
      const satRoot=path.join(scratch,"r3-stopped-saturated");await mkdir(satRoot);
      await writeFile(path.join(satRoot,"settings.json"),JSON.stringify({retentionDays:30,maxBytes:256*1024}));
      await freshReceipt();
      const stoppedServer=await server({...settings,[rootKey]:satRoot,OPTIMIKE_TEST_R3_CRASH:"after_prepare"});
      const id=key("r3-stopped-saturated"),relative="Allowed/R3-stopped-saturated.md";
      let planned;
      try {
        planned=(await plan(stoppedServer,relative,id,"Prepared, then the journal saturates.\n")).body;
        assert.ok(planned.planRef,JSON.stringify(planned));
        assert.equal((await apply(stoppedServer,planned,id)).body.outcome,"outcome_unknown");
      } finally { await stoppedServer.close(); }
      const fill=openJournal({root:satRoot,vault,syncRoots:[]});
      try {
        assert.equal(fill.preparedStatus(operationId(planned)).copy,"intact");
        for(let i=0;i<100&&!fill.capacityStatus().saturated;i++) {
          try { fill.append({path:`Filler/${i}.md`,event:"create",origin:"editor-save",bytes:Buffer.from(("capacity filler "+i+"\n").repeat(1000)),observedMs:Date.now()}); }
          catch(error) { assert.equal(error.code,"JOURNAL_CAPACITY"); }
        }
        assert.equal(fill.capacityStatus().saturated,true,"the journal is saturated before the resume");
      } finally { fill.close(); }
      const resumed=await server({...settings,[rootKey]:satRoot});
      try {
        const answer=(await apply(resumed,planned,id)).body;
        assert.equal(answer.outcome,"rejected",JSON.stringify(answer));
        assert.equal(answer.refusal?.mutationMayHaveApplied,false);
        assert.equal(await bytes(relative),undefined,"never published with the stopped worker's dates");
        assert.equal(linksFor(relative),0);
        const j=openJournal({root:satRoot,vault,syncRoots:[]});
        try { assert.ok(j.preparedStatus(operationId(planned)).abandonedAt,"the dated copy is abandoned"); } finally { j.close(); }
        await freshReceipt();
        const id2=key("r3-stopped-saturated-again");
        const replanned=(await plan(resumed,relative,id2,"Prepared, then the journal saturates.\n")).body;
        const second=(await apply(resumed,replanned,id2)).body;
        assert.equal(second.outcome,"rejected",JSON.stringify(second));
        assert.equal(second.refusal?.reasonCode,"save_journal_prepare_refused");
        assert.equal(second.refusal?.mutationMayHaveApplied,false);
        assert.equal(await bytes(relative),undefined);
      } finally { await resumed.close(); }
    });
    if (wanted("r3-integration")) await check("R3 actual MCP: full journal refuses preparation with no vault effect",async()=>{
      const fullRoot=path.join(scratch,"r3-full");await mkdir(fullRoot);
      await writeFile(path.join(fullRoot,"settings.json"),JSON.stringify({retentionDays:30,maxBytes:256*1024}));
      const fill=openJournal({root:fullRoot,vault,syncRoots:[]});
      let refused=false;
      try {
        for(let i=0;i<100;i++) {
          try { fill.append({path:`Filler/${i}.md`,event:"create",origin:"editor-save",bytes:Buffer.from(("capacity filler "+i+"\n").repeat(1000)),observedMs:Date.now()}); }
          catch(error) { assert.equal(error.code,"JOURNAL_CAPACITY"); refused=true; break; }
        }
        assert.equal(refused,true,"the real SQLite page ceiling was reached");
        assert.equal(fill.capacityStatus().saturated,true);
      } finally { fill.close(); }
      await freshReceipt();const instance=await server({...settings,[rootKey]:fullRoot});
      const relative="Allowed/R3-full.md",id=key("r3-full");
      try {
        const planned=(await plan(instance,relative,id,"Normal small note, journal full.\n")).body;
        assert.ok(planned.planRef,JSON.stringify(planned));
        const answer=(await apply(instance,planned,id)).body;
        assert.equal(answer.outcome,"rejected",JSON.stringify(answer));
        assert.equal(answer.refusal.reasonCode,"save_journal_prepare_refused");
        assert.equal(await bytes(relative),undefined);assert.equal(linksFor(relative),0);
      } finally { await instance.close(); }
    });
    if (wanted("r3-integration")) await check("R3 actual MCP: crash after publication recovers the same plan without another vault effect",async()=>{
      await freshReceipt();const instance=await server({...settings,OPTIMIKE_TEST_R3_CRASH:"after_publication"});
      const relative="Allowed/R3-after.md",id=key("r3-after");let planned;
      try {
        planned=(await plan(instance,relative,id,"Published but not confirmed.\n")).body;
        assert.ok(planned.planRef,JSON.stringify(planned));
        await assert.rejects(apply(instance,planned,id));
      } finally { await instance.close(); }
      published(planned,await bytes(relative));
      assert.equal(r3State(planned).state,"prepared");assert.equal(linksFor(relative),1);
      const fresh=await recovered();
      try {
        const answer=(await status(fresh,planned)).body;
        assert.equal(r3State(planned).state,settledHere(answer));
        const replay=(await apply(fresh,planned,id)).body;
        if (confirmsHere) assert.equal(replay.outcome,"committed"); else pending(replay);
        assert.equal(linksFor(relative),1,"status and replay made no new link");
      } finally { await fresh.close(); }
    });
    // M3: a plan prepared by the save journal is never settled committed without the journal's confirmation, even
    // when the server restarts without the trial: it stays uncertain and visible, then settles once the journal answers.
    if (wanted("r3-integration")) await check("R3 actual MCP: a restart without the save journal leaves a prepared publication uncertain, never committed",async()=>{
      await freshReceipt();const instance=await server({...settings,OPTIMIKE_TEST_R3_CRASH:"after_publication"});
      const relative="Allowed/R3-no-trial.md",id=key("r3-no-trial");let planned;
      try {
        planned=(await plan(instance,relative,id,"Published, then the server restarts without the journal.\n")).body;
        assert.ok(planned.planRef,JSON.stringify(planned));
        await assert.rejects(apply(instance,planned,id));
      } finally { await instance.close(); }
      published(planned,await bytes(relative));
      assert.equal(r3State(planned).state,"prepared");
      const bare=await server({NODE_OPTIONS:env().NODE_OPTIONS+" --import="+pathToFileURL(clockFile).href});
      try {
        const answer=(await status(bare,planned)).body;
        assert.notEqual(answer.outcome,"committed",JSON.stringify(answer));
        assert.equal(answer.outcome,"outcome_unknown",JSON.stringify(answer));
        assert.equal(answer.refusal?.reasonCode,"save_journal_publication_pending",JSON.stringify(answer));
        assert.notEqual((await status(bare,planned)).body.outcome,"committed","a second status does not settle it either");
      } finally { await bare.close(); }
      assert.equal(r3State(planned).state,"prepared","the journal still keeps the prepared copy");
      const fresh=await recovered();
      try {
        const answer=(await status(fresh,planned)).body;
        assert.equal(r3State(planned).state,settledHere(answer));
        assert.equal(linksFor(relative),1,"no new link");
      } finally { await fresh.close(); }
    });
    // A2 with A1's variable: a creation lost after committed is recorded by a write event of this server (the next
    // note-create plan, or its next startup), never by an alerts read, which changes no byte of the save journal and
    // says when and by which event the last reconciliation ran. The test-only module path has no A2.
    if (wanted("r3-integration") && !viaTestModule && !confirmsHere) await check("R3 actual MCP (outside Linux): no creation is confirmed, read or recorded as lost; each skipped note is counted as identity-unavailable",async()=>{
      // Same sequence as the Linux case below, with the documented closure: the server's clock runs 60 s ahead (clockFile),
      // so the 2 s write window is not what skips a note. Nothing is read from the vault: no loss, no byte changed.
      const a2Root=path.join(scratch,"r3-a2");await mkdir(a2Root);
      const a2={...settings,[rootKey]:a2Root,NODE_OPTIONS:env().NODE_OPTIONS+" --import="+pathToFileURL(clockFile).href};
      const storeBytes=async(dir=a2Root,out={})=>{for(const e of await readdir(dir,{withFileTypes:true})){const full=path.join(dir,e.name);
        if(e.isDirectory()) await storeBytes(full,out); else out[path.relative(a2Root,full)]=sha(await readFile(full));} return out;};
      const alerts=async instance=>(await call(instance,"obsidian_save_journal_alerts",{state:"open",limit:200})).body;
      const journalState=planned=>{const j=openJournal({root:a2Root,vault,syncRoots:[]});try{return j.preparedStatus(operationId(planned));}finally{j.close();}};
      const unconfirmed=async(instance,relative,id,text)=>{await freshReceipt();const planned=(await plan(instance,relative,id,text)).body;
        assert.ok(planned.planRef,JSON.stringify(planned));pending((await apply(instance,planned,id)).body);
        published(planned,await bytes(relative));return planned;};
      // Only identity-unavailable, and every skipped note is counted: unread is the sum of the counts.
      const onlyUnavailable=(body,atLeast)=>{const last=body.serverReconciliation?.last;assert.ok(last,JSON.stringify(body.serverReconciliation));
        assert.equal(last.done,true,JSON.stringify(last));assert.ok(!Number.isNaN(Date.parse(last.at)));
        assert.deepEqual(Object.keys(last.skipped).filter(reason=>reason!=="identity-unavailable"),[],JSON.stringify(last));
        assert.equal(last.unread,last.skipped["identity-unavailable"]??0,JSON.stringify(last));
        assert.ok(last.unread>=atLeast,JSON.stringify(last));return last;};
      const noLoss=(body,relative)=>{assert.ok(Array.isArray(body.losses),JSON.stringify(body));assert.deepEqual(body.losses.filter(l=>l.path===relative),[],JSON.stringify(body.losses));};
      let instance=await server(a2);
      const lost="Allowed/A2-lost.md",stopped="Allowed/A2-stopped.md";let lostPlan,stoppedPlan;
      try {
        lostPlan=await unconfirmed(instance,lost,key("a2-lost"),"A2 server version.\n");
        await writeFile(path.join(vault,lost),"Another device's version.\n");
        const before=await storeBytes();
        const read=await alerts(instance);
        noLoss(read,lost);
        assert.deepEqual(await storeBytes(),before,"an alerts read changes no byte of the save journal");
        assert.equal(read.serverReconciliation?.last?.trigger,"obsidian_note_create_apply",JSON.stringify(read.serverReconciliation));
        onlyUnavailable(read,0);
        await freshReceipt();assert.ok((await plan(instance,"Allowed/A2-next.md",key("a2-next"),"Next plan, never applied.\n")).body.planRef);
        const afterPlan=await alerts(instance);
        assert.equal(afterPlan.serverReconciliation?.last?.trigger,"obsidian_note_create_plan",JSON.stringify(afterPlan.serverReconciliation));
        noLoss(afterPlan,lost);onlyUnavailable(afterPlan,1);
        const kept=journalState(lostPlan);
        assert.equal(kept.state,"prepared","nothing from the vault was journaled: the plan is neither published nor diverged");
        assert.equal(kept.copy,"intact");assert.equal(kept.publishedSeq,undefined);
        stoppedPlan=await unconfirmed(instance,stopped,key("a2-stopped"),"A2 lost while the server is stopped.\n");
      } finally { await instance.close(); }
      await unlink(path.join(vault,stopped));
      await freshReceipt();instance=await server(a2);
      try {
        const read=await alerts(instance);
        assert.equal(read.serverReconciliation?.last?.trigger,"startup",JSON.stringify(read.serverReconciliation));
        noLoss(read,stopped);noLoss(read,lost);onlyUnavailable(read,1);
        assert.equal(journalState(stoppedPlan).state,"prepared");
      } finally { await instance.close(); }
    });
    if (wanted("r3-integration") && !viaTestModule && confirmsHere) await check("R3 actual MCP: a lost creation is recorded at the next plan and at restart, never by an alerts read",async()=>{
      // Its own save journal: the other cases' pending checks stay theirs.
      // The server's clock runs 60 s ahead (clockFile), never by waiting: the vault effects of this test are past the
      // reconciliation's 2 s write window when the next event reads them (the window itself is M9 of
      // test-save-journal-alerts.mjs: a loss less than 2 s before an event is recorded at the event after it).
      const a2Root=path.join(scratch,"r3-a2");await mkdir(a2Root);
      const a2={...settings,[rootKey]:a2Root,NODE_OPTIONS:env().NODE_OPTIONS+" --import="+pathToFileURL(clockFile).href};
      const storeBytes=async(dir=a2Root,out={})=>{for(const e of await readdir(dir,{withFileTypes:true})){const full=path.join(dir,e.name);
        if(e.isDirectory()) await storeBytes(full,out); else out[path.relative(a2Root,full)]=sha(await readFile(full));} return out;};
      const alerts=async(instance,args={state:"open",limit:200})=>(await call(instance,"obsidian_save_journal_alerts",args)).body;
      const lossesOf=(body,relative)=>{assert.ok(Array.isArray(body.losses),JSON.stringify(body));return body.losses.filter(l=>l.path===relative);};
      const committed=async(instance,relative,id,text)=>{await freshReceipt();const planned=(await plan(instance,relative,id,text)).body;
        assert.equal((await apply(instance,planned,id)).body.outcome,"committed");return planned;};
      const restorable=async(instance,loss,planned)=>{assert.equal(loss.report?.planId,operationId(planned),JSON.stringify(loss));
        const restored=(await alerts(instance,{alertId:loss.alertId,includeBytes:true})).restored;
        assert.equal(restored?.verified,true,JSON.stringify(restored));assert.equal(restored.sha256,recorded(planned).sha256);};
      let instance=await server(a2);
      const lost="Allowed/A2-lost.md",stopped="Allowed/A2-stopped.md";let lostPlan,stoppedPlan;
      try {
        lostPlan=await committed(instance,lost,key("a2-lost"),"A2 server version.\n");
        await writeFile(path.join(vault,lost),"Another device's version.\n");
        const before=await storeBytes();
        const read=await alerts(instance);
        assert.deepEqual(lossesOf(read,lost),[],"an alerts read alone records no loss");
        assert.deepEqual(await storeBytes(),before,"an alerts read changes no byte of the save journal");
        assert.equal(read.serverReconciliation?.last?.trigger,"obsidian_note_create_apply",JSON.stringify(read.serverReconciliation));
        assert.equal(read.serverReconciliation.last.done,true);assert.ok(!Number.isNaN(Date.parse(read.serverReconciliation.last.at)));
        await freshReceipt();assert.ok((await plan(instance,"Allowed/A2-next.md",key("a2-next"),"Next plan, never applied.\n")).body.planRef);
        const afterPlan=await alerts(instance);
        assert.equal(afterPlan.serverReconciliation?.last?.trigger,"obsidian_note_create_plan");
        const [loss]=lossesOf(afterPlan,lost);assert.ok(loss,"the next plan recorded the loss: "+JSON.stringify(afterPlan.losses));
        await restorable(instance,loss,lostPlan);
        stoppedPlan=await committed(instance,stopped,key("a2-stopped"),"A2 lost while the server is stopped.\n");
      } finally { await instance.close(); }
      await unlink(path.join(vault,stopped));
      await freshReceipt();instance=await server(a2);
      try {
        const read=await alerts(instance);
        assert.equal(read.serverReconciliation?.last?.trigger,"startup",JSON.stringify(read.serverReconciliation));
        const [loss]=lossesOf(read,stopped);assert.ok(loss,"the restart recorded the loss: "+JSON.stringify(read.losses));
        await restorable(instance,loss,stoppedPlan);
      } finally { await instance.close(); }
    });
    // N6 end to end, proof annotates and a person closes: a committed creation a person moves to another note name is not
    // recorded as a move (no `relocated`): the loss alert at its path opens, names its plan, keeps its bytes, and stays
    // open at the next reconciliations, whatever becomes of the moved file. The server clock runs 60 s ahead (clockFile).
    if (wanted("r3-integration") && !viaTestModule && confirmsHere) await check("R3 actual MCP (N6): a committed creation a person moves leaves its loss alert open, named by its plan, until a person closes it",async()=>{
      const n6Root=path.join(scratch,"r3-n6");await mkdir(n6Root);
      const n6={...settings,[rootKey]:n6Root,NODE_OPTIONS:env().NODE_OPTIONS+" --import="+pathToFileURL(clockFile).href};
      const alerts=async instance=>(await call(instance,"obsidian_save_journal_alerts",{state:"open",limit:200})).body;
      const lossesOf=(body,relative)=>{assert.ok(Array.isArray(body.losses),JSON.stringify(body));return body.losses.filter(l=>l.path===relative);};
      const trigger=async(instance,label)=>{await freshReceipt();assert.ok((await plan(instance,`Allowed/N6-${label}.md`,key("n6-"+label),"Trigger.\n")).body.planRef);};
      const instance=await server(n6);
      try {
        await freshReceipt();const id=key("n6-moved");const planned=(await plan(instance,"Allowed/N6-moved.md",id,"Filed by a person.\n")).body;
        assert.equal((await apply(instance,planned,id)).body.outcome,"committed");
        await mkdir(path.join(vault,"Allowed","Filed"),{recursive:true});
        await rename(path.join(vault,"Allowed","N6-moved.md"),path.join(vault,"Allowed","Filed","N6 renamed.md"));
        await trigger(instance,"next");
        const read=await alerts(instance);
        assert.equal(read.serverReconciliation?.last?.done,true,JSON.stringify(read.serverReconciliation));
        assert.equal(read.serverReconciliation?.last?.relocated,undefined,"no move is recorded");
        const [loss]=lossesOf(read,"Allowed/N6-moved.md");
        assert.ok(loss,"the move leaves the loss alert open at the creation's path");
        assert.equal(loss.report?.planId,operationId(planned),JSON.stringify(loss));
        await unlink(path.join(vault,"Allowed","Filed","N6 renamed.md"));
        await trigger(instance,"after");
        assert.equal(lossesOf(await alerts(instance),"Allowed/N6-moved.md").length,1,"still open: only a person closes it");
      } finally { await instance.close(); }
    });
    // M3 on A1's production path: NODE_ENV=production, the compiled server, the save journal reached only through
    // OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR (this repository's store), no test seam of the product. The write
    // worker stops just after its link (PRODUCTION preload), so the journal never confirms during the apply.
    // The next server starts after the awaited apply answer and close; an execution lease the writer left is
    // passed by the advanced clock (clockFile), as in the r3-integration M3 case, never by waiting.
    if (wanted("r3-production")) {
      const home=path.join(scratch,"production-home");await mkdir(home,{recursive:true});
      const productionFile=path.join(scratch,"production.mjs");await writeFile(productionFile,PRODUCTION);
      const production=({journal=false,stopAfterLinkOf,clock=false}={})=>server({
        ...(journal?{OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR:r3Root}:{}),
        NODE_ENV:"production",R3_PRODUCTION_HOME:home,
        ...(stopAfterLinkOf?{R3_PRODUCTION_STOP_AFTER_LINK:path.join(vault,...stopAfterLinkOf.split("/"))}:{}),
        NODE_OPTIONS:[env().NODE_OPTIONS,"--import="+pathToFileURL(productionFile).href,
          ...(clock?["--import="+pathToFileURL(clockFile).href]:[])].join(" ")});
      await check("R3 production: a creation prepared with the save journal variable is never committed by a server without it",async()=>{
        await freshReceipt();
        const relative="Allowed/R3-production.md",id=key("r3-production");let planned,first;
        const writer=await production({journal:true,stopAfterLinkOf:relative});
        try {
          planned=(await plan(writer,relative,id,"Prepared in production, then settled by a server without the journal.\n")).body;
          assert.ok(planned.planRef,JSON.stringify(planned));
          first=(await apply(writer,planned,id)).body;
        } finally { await writer.close(); }
        assert.notEqual(first?.outcome,"committed",JSON.stringify(first));
        published(planned,await bytes(relative));
        assert.equal(linksFor(relative),1);
        assert.equal(r3State(planned).state,"prepared","the production variable kept the copy before the effect");
        const bare=await production({clock:true});
        try {
          const answer=(await status(bare,planned)).body;
          assert.notEqual(answer.outcome,"committed",JSON.stringify(answer));
          assert.equal(answer.outcome,"outcome_unknown",JSON.stringify(answer));
          assert.equal(answer.refusal?.reasonCode,"save_journal_publication_pending",JSON.stringify(answer));
          assert.notEqual((await status(bare,planned)).body.outcome,"committed","a second status does not settle it either");
        } finally { await bare.close(); }
        assert.equal(r3State(planned).state,"prepared","the journal still keeps the prepared copy");
        const journaled=await production({journal:true,clock:true});
        try {
          const answer=(await status(journaled,planned)).body;
          const settled=settledHere(answer);
          if (confirmsHere) {
            assert.equal(answer.effectProof?.details?.saveJournalPlanId,operationId(planned),JSON.stringify(answer));
            assert.equal(answer.effectProof?.details?.saveJournalSha256,recorded(planned).sha256,JSON.stringify(answer));
          } else pending((await status(journaled,planned)).body);
        } finally { await journaled.close(); }
        assert.equal(r3State(planned).state,confirmsHere?"published":"prepared");
        assert.equal(linksFor(relative),1,"no new link");
      });
      // The other way round: a creation published by a server without the variable is never committed by a server
      // started with it, since the journal never kept it (fail-closed). The journal invents no copy for it.
      await check("R3 production: a creation published without the save journal variable stays unconfirmed under it",async()=>{
        await freshReceipt();
        const relative="Allowed/R3-production-unprepared.md",id=key("r3-production-unprepared");let planned,first;
        const writer=await production({stopAfterLinkOf:relative});
        try {
          planned=(await plan(writer,relative,id,"Published in production without the journal.\n")).body;
          assert.ok(planned.planRef,JSON.stringify(planned));
          first=(await apply(writer,planned,id)).body;
        } finally { await writer.close(); }
        assert.notEqual(first?.outcome,"committed",JSON.stringify(first));
        published(planned,await bytes(relative));
        assert.equal(linksFor(relative),1);
        const never=()=>{const j=openJournal({root:r3Root,vault,syncRoots:[]});try{return j.preparedStatus(operationId(planned));}finally{j.close();}};
        assert.equal(never(),null,"never prepared");
        const journaled=await production({journal:true,clock:true});
        try {
          const answer=(await status(journaled,planned)).body;
          console.log("R3 production, unprepared under the journal: "+JSON.stringify({apply:first?.outcome??first?.refusal?.reasonCode??null,
            outcome:answer.outcome,reasonCode:answer.refusal?.reasonCode,effectProof:answer.effectProof?.kind??null}));
          assert.notEqual(answer.outcome,"committed",JSON.stringify(answer));
          assert.equal(answer.outcome,"outcome_unknown",JSON.stringify(answer));
          assert.notEqual((await status(journaled,planned)).body.outcome,"committed","a second status does not settle it either");
        } finally { await journaled.close(); }
        assert.equal(never(),null,"the journal invents no copy");
        assert.equal(linksFor(relative),1,"no new link");
      });
    }
    if (wanted("r3-integration")) await check("R3 actual MCP: a publication overtaken before confirmation stays a durable publication to verify",async()=>{
      await freshReceipt();const instance=await server({...settings,OPTIMIKE_TEST_R3_CRASH:"after_publication"});
      const relative="Allowed/R3-overtaken.md",id=key("r3-overtaken");let planned;
      try {
        planned=(await plan(instance,relative,id,"Agent original durable body.\n")).body;
        assert.ok(planned.planRef,JSON.stringify(planned));
        await assert.rejects(apply(instance,planned,id));
      } finally { await instance.close(); }
      const planId=operationId(planned),expected=published(planned,await bytes(relative));
      assert.equal(sha(await bytes(relative)),expected);
      // Controlled external writer, after actual server termination, before recovery.
      await writeFile(path.join(vault,relative),"External replacement before confirmation.\n");
      // A second connection to the save journal (it stands for the plugin's worker) stays open during the
      // recovery: it observes the external bytes before the recovered server reads the plan.
      const watcher=openJournal({root:r3Root,vault,syncRoots:[]});
      const journalDir=watcher.directory;
      try {
        watcher.reconcile(relative,await bytes(relative));
        const fresh=await recovered();
        try {
          const first=(await status(fresh,planned)).body;
          const second=(await status(fresh,planned)).body;
          assert.equal(first.outcome,"outcome_unknown",JSON.stringify(first));
          assert.equal(second.outcome,"outcome_unknown",JSON.stringify(second));
          // The recovered server names the kept copy: plan, version digest, and the same status action.
          // Outside Linux the server reads nothing of the note: it cannot name the copy, and the answer stays pending.
          const proof=[first.effectProof,first.refusal?.effectProof].flat().filter(Boolean).find(item=>item.kind==="save-journal-prepared-copy");
          if (confirmsHere) {
            assert.ok(proof,"status names the kept copy: "+JSON.stringify(first));
            assert.equal(proof.digest,expected);assert.equal(proof.details.planId,planId);
          } else pending(first);
          assert.equal(first.refusal?.reasonCode,"save_journal_publication_pending",JSON.stringify(first));
        } finally { await fresh.close(); }
        // Never a false "published" nor a false "never published", and no second write.
        const kept=watcher.preparedStatus(planId);
        assert.equal(kept.state,"diverged");assert.equal(kept.copy,"intact");
        assert.equal(kept.publishedSeq,undefined);assert.equal(kept.abandonedAt,undefined);
        assert.equal(linksFor(relative),1);
        // On the other connection: the loss checks invent no alert and wait on nothing; the plan is read
        // as a publication to verify.
        assert.equal(watcher.checkDisappearances().filter(f=>f.planId===planId).length,0);
        const announced=watcher.publicationsToVerify().filter(f=>f.planId===planId);
        assert.equal(announced.length,1,JSON.stringify(announced));
        const notice=announced[0];
        assert.equal(notice.reasonCode,"publication-unverified");assert.equal(notice.author,"agent");
        assert.equal(notice.path,relative);assert.equal(notice.sha256,expected);assert.equal(notice.state,"diverged");
        assert.match(notice.reason,/obsidian_note_create_status/);
        const queued=new DatabaseSync(path.join(journalDir,r3DbName),{readOnly:true});
        try { assert.equal(queued.prepare("SELECT count(*) AS n FROM disappearance_checks").get().n,0,"no check waits on the plan"); }
        finally { queued.close(); }
        // Restored through the existing alert path, exact bytes.
        assert.equal(sha(watcher.restoreDisappearance(notice.seq,notice.triggerSeq)),expected);
        // A reader in another process sees the same state, then gets the exact bytes.
        const readerCli=path.join(r3Plugin,"reader.cjs");
        const listed=spawnSync(process.execPath,[readerCli,"publications",journalDir],{encoding:"utf8"});
        assert.equal(listed.status,0,listed.stderr);
        const rows=listed.stdout.trim().split("\n").filter(Boolean).map(JSON.parse).filter(row=>row.planId===planId);
        assert.equal(rows.length,1,listed.stdout);
        assert.equal(rows[0].state,"diverged");assert.equal(rows[0].copy,"intact");assert.equal(rows[0].sha256,expected);
        assert.equal(rows[0].notifiedAt,null);
        const got=spawnSync(process.execPath,[readerCli,"get",journalDir,expected]);
        assert.equal(got.status,0,String(got.stderr));assert.equal(sha(got.stdout),expected);
        // Shown once acknowledged, kept open: no automatic closure.
        watcher.markNotified([notice]);
        const open=watcher.publicationsToVerify().filter(f=>f.planId===planId);
        assert.equal(open.length,1);assert.ok(open[0].notifiedAt);
        // Retention releases nothing while it is open.
        assert.equal(watcher.prune().purged,0);
        assert.equal(sha(watcher.restoreDisappearance(notice.seq,notice.triggerSeq)),expected);
      } finally { watcher.close(); }
      // The link does not depend on the operations journal: the save journal alone, copied where no
      // operations journal exists, still names the plan and gives back its exact bytes.
      const alone=path.join(scratch,"r3-alone");await mkdir(alone,{recursive:true});
      for (const name of await readdir(journalDir)) await writeFile(path.join(alone,name),await readFile(path.join(journalDir,name)));
      const readerCli=path.join(r3Plugin,"reader.cjs");
      const listed=spawnSync(process.execPath,[readerCli,"publications",alone],{encoding:"utf8",env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot??""}});
      assert.equal(listed.status,0,listed.stderr);
      const row=listed.stdout.trim().split("\n").filter(Boolean).map(JSON.parse).find(item=>item.planId===planId);
      assert.ok(row&&row.notifiedAt&&row.sha256===expected,listed.stdout);
      const got=spawnSync(process.execPath,[readerCli,"get",alone,expected]);
      assert.equal(sha(got.stdout),expected);
      const reopened=openJournal({root:r3Root,vault,syncRoots:[]});
      try { assert.equal(reopened.publicationsToVerify().filter(f=>f.planId===planId).length,1,"still open after a restart"); }
      finally { reopened.close(); }
      console.log('GUARANTEE '+JSON.stringify({case:'publication-overtaken-before-confirmation',outcome:'outcome_unknown',state:'diverged',copy:'intact',notice:'publication-unverified',secondPublication:false}));
    });
    // Contre-revue du 05/12 (I2): the worker refuses with proof of no effect (the target appeared after the
    // server's admission, before the worker's check); the server answers conflict. Its prepared plan must
    // be settled (abandoned), or the save journal shows a publication to verify that never happened.
    if (wanted("r3-refusal")) await check("R3 actual MCP: a refusal proven without effect keeps no copy in the save journal",async()=>{
      await freshReceipt();const instance=await server(settings);
      const relative="Allowed/R3-refused.md",id=key("r3-refused"),fault=path.join(faults,"readdir-competitor");
      try {
        const planned=(await plan(instance,relative,id,"Refused after admission.\n")).body;
        assert.ok(planned.planRef,JSON.stringify(planned));
        await writeFile(fault,JSON.stringify({dir:path.join(vault,"Allowed"),to:path.join(vault,relative),text:"Competitor.\n"}));
        const answer=(await apply(instance,planned,id)).body;
        assert.equal(existsSync(fault),false,"the fault ran in the worker");
        assert.equal(answer.outcome,"conflict",JSON.stringify(answer));
        assert.equal(answer.refusal?.reasonCode,"headless_create_target_exists");
        assert.equal((await bytes(relative)).toString(),"Competitor.\n","the competitor's note is untouched");
        assert.equal(linksFor(relative),0);
        // Refused by the worker's admission, before it dated the bytes: the save journal never kept a copy of them.
        const j=openJournal({root:r3Root,vault,syncRoots:[]});
        try {
          assert.equal(j.preparedStatus(operationId(planned)),null);
          assert.deepEqual(j.publicationsToVerify().filter(item=>item.planId===operationId(planned)),[]);
        } finally { j.close(); }
      } finally { await rm(fault,{force:true}); await instance.close(); }
    });
    // Contre-revue du 05/12 (B3): an unexplained storage error, persisted by another connection (the
    // plugin's), saturates the save journal; the server's trial, which opens a fresh connection, must
    // then refuse to prepare, so no agent write starts.
    if (wanted("r3-refusal")) await check("R3 actual MCP: a journal saturated by an unexplained storage error refuses preparation with no vault effect",async()=>{
      const satRoot=path.join(scratch,"r3-saturated");await mkdir(satRoot,{recursive:true});
      const plugin=openJournal({root:satRoot,vault,syncRoots:[]});
      try {
        const exec=DatabaseSync.prototype.exec;
        DatabaseSync.prototype.exec=function(sql){
          if(sql==="BEGIN IMMEDIATE"){DatabaseSync.prototype.exec=exec;throw Object.assign(new Error("database or disk is full"),{errcode:13});}
          return exec.call(this,sql);
        };
        try { assert.throws(()=>plugin.append({path:"Big.md",event:"create",origin:"editor-save",bytes:Buffer.from("y".repeat(60_000)),observedMs:Date.now()}),{code:"JOURNAL_CAPACITY"}); }
        finally { DatabaseSync.prototype.exec=exec; }
        assert.equal(plugin.capacityStatus().causes.refusedCapture,"error");
      } finally { plugin.close(); }
      await freshReceipt();const instance=await server({...settings,[rootKey]:satRoot});
      const relative="Allowed/R3-saturated.md",id=key("r3-saturated");
      try {
        const planned=(await plan(instance,relative,id,"Small note, journal saturated."+"\n")).body;
        assert.ok(planned.planRef,JSON.stringify(planned));
        const answer=(await apply(instance,planned,id)).body;
        assert.equal(answer.outcome,"rejected",JSON.stringify(answer));
        assert.equal(answer.refusal?.reasonCode,"save_journal_prepare_refused");
        assert.equal(await bytes(relative),undefined);assert.equal(linksFor(relative),0);
        const j=openJournal({root:satRoot,vault,syncRoots:[]});
        try { assert.equal(j.preparedStatus(operationId(planned)),null,"no receipt was given"); } finally { j.close(); }
      } finally { await instance.close(); }
    });
    // Règle 2 du 05/12 (W8): the saturation arrives after the server's trial read capacityStatus and before it
    // prepares. The seam lives here only: the server loads this wrapper as its journal module (the test-only
    // OPTIMIKE_TEST_R3_MODULE), which, once armed by a fault file, lets another connection persist an
    // unexplained storage refusal right after returning the trial's read. The journal itself must refuse.
    if (wanted("r3-refusal")) await check("R3 actual MCP: a saturation arriving after the server's read is refused by the journal itself",async()=>{
      const lateRoot=path.join(scratch,"r3-late-saturation");await mkdir(lateRoot,{recursive:true});
      const wrapper=path.join(scratch,"r3-late-saturation.cjs"),armed=path.join(faults,"r3-saturate-after-read"),seen=path.join(scratch,"r3-late-read.json");
      await writeFile(wrapper,`const fs=require("node:fs");const { DatabaseSync }=require("node:sqlite");
const store=require(${JSON.stringify(path.join(r3Plugin,"store.cjs"))});
function saturate(config){
  const other=store.openJournal(config);
  try {
    const exec=DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec=function(sql){
      if(sql==="BEGIN IMMEDIATE"){DatabaseSync.prototype.exec=exec;throw Object.assign(new Error("database or disk is full"),{errcode:13});}
      return exec.call(this,sql);
    };
    try { other.append({path:"Late.md",event:"create",origin:"editor-save",bytes:Buffer.from("y".repeat(60000)),observedMs:Date.now()}); }
    catch(error){ if(error.code!=="JOURNAL_CAPACITY") throw error; }
    finally { DatabaseSync.prototype.exec=exec; }
  } finally { other.close(); }
}
module.exports={...store,openJournal(config){
  const journal=store.openJournal(config);
  return {...journal,capacityStatus(){
    const status=journal.capacityStatus();
    if(fs.existsSync(${JSON.stringify(armed)})){fs.unlinkSync(${JSON.stringify(armed)});fs.writeFileSync(${JSON.stringify(seen)},JSON.stringify(status));saturate(config);}
    return status;
  }};
}};
`);
      await writeFile(armed,"armed\n");
      await freshReceipt();const instance=await server({...settings,OPTIMIKE_TEST_R3_MODULE:wrapper,[rootKey]:lateRoot});
      const relative="Allowed/R3-late-saturation.md",id=key("r3-late-saturation");
      try {
        const planned=(await plan(instance,relative,id,"Small note, saturated after the read."+"\n")).body;
        assert.ok(planned.planRef,JSON.stringify(planned));
        const answer=(await apply(instance,planned,id)).body;
        assert.equal(existsSync(armed),false,"the seam ran in the server's trial");
        assert.equal(JSON.parse(readFileSync(seen,"utf8")).saturated,false,"the server's read saw no saturation");
        assert.equal(answer.outcome,"rejected",JSON.stringify(answer));
        assert.equal(answer.refusal?.reasonCode,"save_journal_prepare_refused");
        assert.equal(await bytes(relative),undefined);assert.equal(linksFor(relative),0);
        const j=openJournal({root:lateRoot,vault,syncRoots:[]});
        try {
          assert.equal(j.preparedStatus(operationId(planned)),null,"no receipt was given");
          assert.equal(j.capacityStatus().causes.refusedCapture,"error","the saturation the journal refused on");
        } finally { j.close(); }
      } finally { await rm(armed,{force:true}); await instance.close(); }
    });
    // Item 5 (06/12): opening the journal is part of the preparation. A generation that cannot become writable
    // (A3b: another generation's journal takes the shared maxBytes budget) refuses before any effect, instead of
    // an internal error. Real store and real refusal: another generation's journal file fills the budget.
    if (wanted("r3-refusal")) await check("R3 actual MCP: a journal that cannot open (A3b) refuses preparation with no vault effect",async()=>{
      const a3bRoot=path.join(scratch,"r3-a3b");await mkdir(a3bRoot,{recursive:true});
      await writeFile(path.join(a3bRoot,"settings.json"),JSON.stringify({retentionDays:30,maxBytes:256*1024}));
      const first=openJournal({root:a3bRoot,vault,syncRoots:[]});const directory=first.directory;first.close();
      await writeFile(path.join(directory,"journal-generation-2.sqlite"),Buffer.alloc(300*1024));
      assert.throws(()=>openJournal({root:a3bRoot,vault,syncRoots:[]}),{code:"GENERATION_NOT_WRITABLE"});
      await freshReceipt();const instance=await server({...settings,[rootKey]:a3bRoot});
      const relative="Allowed/R3-a3b.md",id=key("r3-a3b");
      try {
        const planned=(await plan(instance,relative,id,"Small note, the journal cannot open.\n")).body;
        assert.ok(planned.planRef,JSON.stringify(planned));
        const answer=(await apply(instance,planned,id)).body;
        assert.equal(answer?.outcome,"rejected",JSON.stringify(answer));
        assert.equal(answer?.refusal?.reasonCode,"save_journal_prepare_refused");
        assert.equal(await bytes(relative),undefined);assert.equal(linksFor(relative),0);
      } finally { await instance.close(); }
    });
    // Item 5: close() records a clock sample and can fail (SQLITE_BUSY) after the receipt is durable. The receipt
    // stands: the creation proceeds once, and the journal confirms it. The seam fails the first close once.
    const failingJournal=async(name,body)=>{
      const wrapper=path.join(scratch,name+".cjs"),armed=path.join(faults,name);
      await writeFile(wrapper,`const fs=require("node:fs");const store=require(${JSON.stringify(path.join(r3Plugin,"store.cjs"))});
const armed=${JSON.stringify(armed)};const fire=()=>{if(!fs.existsSync(armed))return false;fs.unlinkSync(armed);return true;};
module.exports={...store,openJournal(config){const journal=store.openJournal(config);return {...journal,${body}};}};
`);
      await writeFile(armed,"armed\n");
      return {wrapper,armed};
    };
    if (wanted("r3-refusal")) await check("R3 actual MCP: close() failing after a durable receipt keeps the receipt, and the creation proceeds once",async()=>{
      const closeRoot=path.join(scratch,"r3-close-busy");await mkdir(closeRoot,{recursive:true});
      const {wrapper,armed}=await failingJournal("r3-close-busy",
        `close(){journal.close();if(fire())throw Object.assign(new Error("database is locked"),{code:"ERR_SQLITE_ERROR",errcode:5});}`);
      await freshReceipt();const instance=await server({...settings,OPTIMIKE_TEST_R3_MODULE:wrapper,[rootKey]:closeRoot});
      const relative="Allowed/R3-close-busy.md",id=key("r3-close-busy");
      try {
        const planned=(await plan(instance,relative,id,"Small note, close fails after the receipt.\n")).body;
        assert.ok(planned.planRef,JSON.stringify(planned));
        const answer=(await apply(instance,planned,id)).body;
        assert.equal(existsSync(armed),false,"the seam ran in the server's trial");
        const settled=settledHere(answer);
        assert.ok(await bytes(relative));assert.equal(linksFor(relative),1);
        const j=openJournal({root:closeRoot,vault,syncRoots:[]});
        try { assert.equal(j.preparedStatus(operationId(planned)).state,settled); } finally { j.close(); }
      } finally { await rm(armed,{force:true}); await instance.close(); }
    });
    // Item 5: a preparation that fails without one of the journal's refusals, after its receipt became durable. The
    // worker abandons that copy under the lock (it can never be published) and refuses: nothing is written, honestly.
    if (wanted("r3-refusal")) await check("R3 actual MCP: an uncertain preparation writes nothing, its copy is abandoned and the plan refused",async()=>{
      const unsureRoot=path.join(scratch,"r3-uncertain");await mkdir(unsureRoot,{recursive:true});
      const {wrapper,armed}=await failingJournal("r3-uncertain",
        `preparePublication(request){const kept=journal.preparePublication(request);if(fire())throw new Error("lost after the commit");return kept;}`);
      await freshReceipt();const instance=await server({...settings,OPTIMIKE_TEST_R3_MODULE:wrapper,[rootKey]:unsureRoot});
      const relative="Allowed/R3-uncertain.md",id=key("r3-uncertain");
      try {
        const planned=(await plan(instance,relative,id,"Small note, receipt uncertain.\n")).body;
        assert.ok(planned.planRef,JSON.stringify(planned));
        const first=(await apply(instance,planned,id)).body;
        assert.equal(existsSync(armed),false,"the seam ran in the worker's preparation");
        assert.equal(first?.outcome,"rejected",JSON.stringify(first));
        assert.equal(first?.refusal?.reasonCode,"save_journal_prepare_refused");
        assert.equal(first?.refusal?.mutationMayHaveApplied,false);
        assert.equal(await bytes(relative),undefined);assert.equal(linksFor(relative),0);
        const j=openJournal({root:unsureRoot,vault,syncRoots:[]});
        try {
          assert.ok(j.preparedStatus(operationId(planned)).abandonedAt,"the durable copy is abandoned, never published");
          assert.deepEqual(j.publicationsToVerify().filter(item=>item.planId===operationId(planned)),[]);
        } finally { j.close(); }
        const again=(await apply(instance,planned,id)).body;
        assert.equal(again.outcome,"rejected");assert.equal(linksFor(relative),0);
      } finally { await rm(armed,{force:true}); await instance.close(); }
    });
    // H2: the check of a kept receipt meets a transient SQLITE_FULL (receiptKept). A plan is dated and prepared once: the
    // worker abandons that copy under the lock and refuses honestly. Nothing is written, nothing is left to verify.
    if (wanted("r3-refusal")) await check("R3 actual MCP: a transient SQLITE_FULL on a kept receipt is an honest refusal, its copy abandoned",async()=>{
      const fullRoot=path.join(scratch,"r3-replay-full");await mkdir(fullRoot,{recursive:true});
      const {wrapper,armed}=await failingJournal("r3-replay-full",
        `preparePublication(request){const kept=journal.preparePublication(request);if(!fire())return kept;
const {DatabaseSync}=require("node:sqlite");const exec=DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec=function(sql){if(sql==="BEGIN IMMEDIATE")throw Object.assign(new Error("synthetic SQLITE_FULL during the replay"),{errcode:13});return exec.call(this,sql);};
try{return journal.preparePublication(request);}finally{DatabaseSync.prototype.exec=exec;}}`);
      await freshReceipt();const instance=await server({...settings,OPTIMIKE_TEST_R3_MODULE:wrapper,[rootKey]:fullRoot});
      const relative="Allowed/R3-replay-full.md",id=key("r3-replay-full");
      try {
        const planned=(await plan(instance,relative,id,"Small note, the replay meets a full disk.\n")).body;
        assert.ok(planned.planRef,JSON.stringify(planned));
        const first=(await apply(instance,planned,id)).body;
        assert.equal(existsSync(armed),false,"the seam ran in the worker's preparation");
        assert.equal(first?.outcome,"rejected",JSON.stringify(first));
        assert.equal(first?.refusal?.reasonCode,"save_journal_prepare_refused",JSON.stringify(first));
        assert.equal(first?.refusal?.mutationMayHaveApplied,false);
        assert.equal(await bytes(relative),undefined);assert.equal(linksFor(relative),0);
        const j=openJournal({root:fullRoot,vault,syncRoots:[]});
        try {
          const kept=j.preparedStatus(operationId(planned));
          assert.ok(kept.abandonedAt,"abandoned, never published");assert.equal(kept.copy,"intact","and restorable");
          assert.deepEqual(j.publicationsToVerify().filter(item=>item.planId===operationId(planned)),[]);
        } finally { j.close(); }
      } finally { await rm(armed,{force:true}); await instance.close(); }
    });
  }

  // H5: the vault effect lock by its real identity (D3). A constat's expected identity refuses another file at the same
  // path; a lock file replaced while held makes the holder's settlement refused, and a peer expecting the held identity
  // does not settle on the new file. On Windows the held lock's directory cannot be renamed at all.
  if (wanted("r3-lock")) {
    const { underVaultEffectLock, vaultEffectLockFile } = await import("../dist/services/operations/saveJournalEffectLock.js");
    const lockModule = path.join(repository, "dist", "services", "operations", "saveJournalEffectLock.js");
    const outcomeOf = async run => { try { return { value: await run() }; } catch (error) { return { code: error.code ?? "NO_CODE" }; } };
    await check("R3 vault effect lock: an expected identity refuses another file at the lock's path", async () => {
      const lockVault = path.join(scratch, "r3-lock-expected"); await mkdir(lockVault, { recursive: true });
      const { file } = vaultEffectLockFile(lockVault);
      const held = await underVaultEffectLock(lockVault, identity => identity);
      const real = await lstat(file, { bigint: true });
      assert.deepEqual([held.file, held.dev, held.ino], [file, String(real.dev), String(real.ino)], "run receives the real identity");
      let ran = false;
      const other = await outcomeOf(() => underVaultEffectLock(lockVault, () => { ran = true; return "settled"; },
        { expected: { dev: held.dev, ino: String(BigInt(held.ino) + 1n) } }));
      assert.deepEqual(other, { code: "VAULT_EFFECT_LOCK_INVALID" });
      assert.equal(ran, false, "nothing runs on another file");
      assert.deepEqual(await outcomeOf(() => underVaultEffectLock(lockVault, () => "settled", { expected: { dev: held.dev, ino: held.ino } })),
        { value: "settled" });
    });
    await check("R3 vault effect lock: a lock file replaced while held is refused to the holder and to a peer expecting it", async () => {
      const lockVault = path.join(scratch, "r3-lock-replaced"); await mkdir(lockVault, { recursive: true });
      const { directory } = vaultEffectLockFile(lockVault);
      let peer, renamed;
      const holder = await outcomeOf(() => underVaultEffectLock(lockVault, async held => {
        try { await rename(directory, directory + ".old"); renamed = true; }
        catch (error) { renamed = error.code; return "holder-settled"; }
        peer = spawnSync(process.execPath, ["--input-type=module", "-e", `
          import { pathToFileURL } from "node:url";
          const { underVaultEffectLock } = await import(pathToFileURL(process.argv[1]));
          try { await underVaultEffectLock(process.argv[2], () => "settled", { expected: JSON.parse(process.argv[3]) }); console.log(JSON.stringify({ value: "settled" })); }
          catch (error) { console.log(JSON.stringify({ code: error.code ?? "NO_CODE" })); }
        `, lockModule, lockVault, JSON.stringify({ dev: held.dev, ino: held.ino })], { encoding: "utf8", timeout: 10_000, env: process.env });
        return "holder-settled";
      }));
      if (process.platform === "win32" && renamed !== true) {
        // The directory of a held lock cannot be renamed: the path never names two files.
        assert.ok(["EPERM", "EBUSY", "EACCES"].includes(renamed), String(renamed));
        assert.deepEqual(holder, { value: "holder-settled" });
        return;
      }
      assert.equal(renamed, true, "the held lock's directory was renamed");
      assert.equal(peer.status, 0, peer.stderr);
      const second = JSON.parse(peer.stdout.trim().split("\n").at(-1));
      assert.deepEqual(second, { code: "VAULT_EFFECT_LOCK_INVALID" }, "a peer expecting the held lock does not settle on the new file");
      assert.deepEqual(holder, { code: "VAULT_EFFECT_LOCK_REPLACED" }, "the holder's settlement under a replaced lock is not a constat");
    });
  }

  // A plan journal that fails (not a concurrent change) while it records a verified creation: the apply answers
  // outcome_unknown on the same plan, never a raw error, so status can settle it. Default path: no save journal.
  if (wanted("journal-error")) await check("a plan-journal error after a committed creation answers outcome_unknown, never a raw error", async () => {
    // The apply module loads the server configuration (through the save journal trial): it reads the environment of
    // this process once, here, as a headless server on the test vault without a save journal; restored for later spawns.
    const saved = { mode: process.env.OBSIDIAN_RUNTIME_MODE, vault: process.env.OBSIDIAN_VAULT };
    process.env.OBSIDIAN_RUNTIME_MODE = "headless-filesystem";
    process.env.OBSIDIAN_VAULT = vault;
    let applyHeadlessNoteCreate;
    try { ({ applyHeadlessNoteCreate } = await import("../dist/services/operations/headlessNoteCreateApply.js")); }
    finally {
      for (const [name, value] of [["OBSIDIAN_RUNTIME_MODE", saved.mode], ["OBSIDIAN_VAULT", saved.vault]]) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
    const { ObsidianNoteReplaceJournal } = await import("../dist/services/operations/obsidianNoteReplaceJournal.js");
    const { VERDICT } = await import("../dist/services/operations/headlessNoteCreate.js");
    const journal = new ObsidianNoteReplaceJournal(path.join(scratch, "journal-error", "plans.sqlite"));
    try {
      const content = "Recorded after the journal failed.\n";
      const planned = journal.create({ idempotencyKey: key("journal-error"), requestDigest: sha("journal-error"), path: "Agents/Journal-error.md",
        beforeSha256: sha(""), afterSha256: sha(content), nextContent: content, bindingFingerprint: sha("binding") });
      let created = 0;
      // The worker is the external boundary: it reports a verified creation.
      const planner = { creationCommand: async () => ({ command: {} }),
        createNote: async plan => { created += 1; return { operationId: plan.operationId, state: "settled", verdict: VERDICT.committed }; } };
      journal.commitAfterVerifiedProof = () => { throw Object.assign(new Error("disk I/O error"), { code: "ERR_SQLITE_ERROR" }); };
      const answered = await applyHeadlessNoteCreate(journal, planner, planned).then(plan => ({ plan }), error => ({ error }));
      assert.equal(answered.error, undefined, "raw error escaped the apply: " + answered.error?.stack);
      assert.equal(created, 1);
      assert.deepEqual([answered.plan.status, answered.plan.failure], ["outcome_unknown", "publication_unverified"]);
      assert.equal(journal.get(planned.operationId)?.status, "outcome_unknown", "the durable plan is outcome_unknown, not left applying");
    } finally { journal.close(); }
  });

  // The worker answered, then synchronous work (the save journal on a slow disk) held the event loop past the execution
  // lease: no heartbeat ran, but this runtime is alive and its answer stands. A refusal that wrote nothing is never
  // recorded as uncertain, nor is a verified creation. Same rule as R-lease of the replacements; the clock is controlled.
  if (wanted("journal-error")) await check("an answer the worker gives after the execution lease's nominal expiry is recorded as that answer", async () => {
    const { applyHeadlessNoteCreate } = await import("../dist/services/operations/headlessNoteCreateApply.js");
    const { ObsidianNoteReplaceJournal } = await import("../dist/services/operations/obsidianNoteReplaceJournal.js");
    const { VERDICT } = await import("../dist/services/operations/headlessNoteCreate.js");
    const { BaseErrorCode, McpError } = await import("../dist/types-global/errors.js");
    let now = Date.parse("2026-12-07T00:00:00.000Z");
    const journal = new ObsidianNoteReplaceJournal(path.join(scratch, "journal-error", "lease-plans.sqlite"),
      { now: () => now, executionLeaseMs: 1_000, executionSweepIntervalMs: 100 });
    try {
      const answers = {
        refused: () => { throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Refused before any effect.",
          { reasonCode: "save_journal_prepare_refused", mutationMayHaveApplied: false, retryable: false }); },
        committed: plan => ({ operationId: plan.operationId, state: "settled", verdict: VERDICT.committed }),
      };
      const recorded = {};
      for (const [name, answer] of Object.entries(answers)) {
        const content = `Answered late: ${name}.\n`;
        const planned = journal.create({ idempotencyKey: key("lease-" + name), requestDigest: sha("lease-" + name), path: `Agents/Lease-${name}.md`,
          beforeSha256: sha(""), afterSha256: sha(content), nextContent: content, bindingFingerprint: sha("binding") });
        const planner = { creationCommand: async () => ({ command: {} }), appliedDates: () => undefined,
          createNote: async plan => { now += 2_000; return answer(plan); },
          reconcileNote: async plan => ({ operationId: plan.operationId, state: "absent" }) };
        const { status, failure } = await applyHeadlessNoteCreate(journal, planner, planned);
        recorded[name] = [status, failure];
      }
      assert.deepEqual(recorded, { refused: ["rejected", "save_journal_prepare_refused"], committed: ["committed", undefined] });
    } finally { journal.close(); }
  });


  if (wanted("audit-control")) await check("the audit sees promise, callback and synchronous calls on vault paths", async () => {
    const canary = path.join(vault, "Outside/Canary.md");
    await writeFile(canary, "canary\n");
    const before = readFileSync(auditLog, "utf8");
    const probe = spawnSync(process.execPath, ["--input-type=module", "-e", [
      "import { rename, open } from 'node:fs/promises'; import { openSync, closeSync, unlinkSync, linkSync } from 'node:fs';",
      "const [a, b, c] = process.argv.slice(1);",
      "await rename(a, b); closeSync(openSync(b, 'r+')); (await open(b, 'r')).close(); linkSync(b, c); unlinkSync(c);",
    ].join(" "), canary, canary + ".moved", canary + ".link"],
    { cwd: scratch, env: { ...process.env, ...env(), AUDIT_ROOTS: JSON.stringify(auditRoots) }, encoding: "utf8" });
    assert.equal(probe.status, 0, probe.stderr);
    const seen = readFileSync(auditLog, "utf8").slice(before.length).trim().split("\n").map(line => JSON.parse(line).op);
    assert.deepEqual(seen, ["rename", "open", "link", "unlink"], "a read-only open is not recorded; every change is");
    await unlink(canary + ".moved");
    await writeFile(auditLog, "");
  });

  if (wanted("startup")) await check("startup refuses a creation configuration that cannot work", async () => {
    const cases = [
      [{ OBSIDIAN_HEADLESS_CREATE_PROTECTION: "" }, "headless_create_protection_unset"],
      [{ OBSIDIAN_HEADLESS_CREATE_PROTECTION: "windows-handle" }, "headless_create_protection_unavailable"],
      [{ OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: path.join(vault, "Outside", "staging") }, "headless_create_staging_invalid"],
    ];
    if (process.platform !== "linux") cases.push([{ OBSIDIAN_HEADLESS_CREATE_PROTECTION: "linux-mount" }, "headless_create_protection_unavailable"]);
    else cases.push([{ OBSIDIAN_HEADLESS_CREATE_PROTECTION: "linux-mount" }, "headless_create_protection_missing"]);
    // A fresh directory under the one given, removed afterwards.
    const other = argument("other-volume") && path.join(argument("other-volume"), path.basename(scratch));
    if (other) cases.push([{ OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: other }, "headless_create_staging_other_volume"]);
    const before = await inventory();
    try {
      for (const [overrides, reason] of cases) {
        const probe = startup(overrides);
        assert.notEqual(probe.status, 0, JSON.stringify(overrides) + " must not start");
        assert.match(probe.output, new RegExp(reason, "u"), JSON.stringify(overrides) + "\n" + probe.output.slice(-2000));
      }
    } finally { if (other) await rm(other, { recursive: true, force: true }); }
    assert.deepEqual(await inventory(), before);
    // Only this case is left out; the rest of the check ran.
    if (!other) skipPart("staging on another volume: pass --other-volume=<directory on another volume or mount>");
  });

  if (wanted("guards")) await check("the test lock root is honoured only with NODE_ENV=test", async () => {
    const { filesystemLockRoot } = await import("../dist/services/operations/headlessWriteAuthority.js");
    const testRoot = process.env.OPTIMIKE_TEST_HEADLESS_LOCK_ROOT;
    assert.equal(filesystemLockRoot(), testRoot);
    process.env.NODE_ENV = "production";
    try { assert.notEqual(filesystemLockRoot(), testRoot, "a production server ignores the test lock root"); }
    finally { process.env.NODE_ENV = "test"; }
  });

  if (wanted("guards")) await check("a vanished mount source is a missing protection, not a raw error", async () => {
    const { publicationSite } = await import("../dist/services/operations/headlessCreateProtection.js");
    // The mount table names a source that no longer exists.
    const grant = path.join(vault, "Allowed");
    const gone = `/optimike-vanished-source-${process.pid}`;
    const mounts = () => [{ id: 1, parentId: 0, device: "0:1", root: "/", point: "/" }, { id: 2, parentId: 1, device: "0:1", root: gone, point: grant }];
    assert.throws(() => publicationSite("linux-mount", vault, grant, "Allowed", staging, "linux", mounts),
      error => error?.details?.reasonCode === "headless_create_protection_missing", "a refusal, not a raw ENOENT");
  });

  if (wanted("guards")) await check("linux-mount: a second view of an allowed directory's source inside the vault is refused", async () => {
    const { publicationSite } = await import("../dist/services/operations/headlessCreateProtection.js");
    // /data/work/agents is bound at /vault/Agents; `extra` binds the same volume once more.
    const table = extra => [
      { id: 1, parentId: 0, device: "0:1", root: "/", point: "/" },
      { id: 2, parentId: 1, device: "8:1", root: "/data/vault", point: "/vault" },
      { id: 3, parentId: 1, device: "8:2", root: "/data/work", point: "/work" },
      { id: 4, parentId: 2, device: "8:2", root: "/data/work/agents", point: "/vault/Agents" },
      ...(extra ? [{ id: 5, parentId: extra.point.startsWith("/vault/") ? 2 : 1, device: "8:2", ...extra }] : []),
    ];
    const reason = extra => {
      try { publicationSite("linux-mount", "/vault", "/vault/Agents", "Agents", "/work/.staging", "linux", () => table(extra)); }
      catch (error) { return error?.details?.reasonCode; }
    };
    for (const extra of [{ root: "/data/work/agents", point: "/vault/Outside/Mirror" }, { root: "/data/work", point: "/vault/Outside/Work" },
      { root: "/data/work/agents/Sub", point: "/vault/Outside/Sub" }]) {
      assert.equal(reason(extra), "headless_create_source_mounted_twice", JSON.stringify(extra));
    }
    // A view outside the vault is not a second view in the vault.
    for (const extra of [undefined, { root: "/data/work/agents", point: "/mnt/elsewhere" }]) {
      assert.notEqual(reason(extra), "headless_create_source_mounted_twice", JSON.stringify(extra));
    }
  });

  if (wanted("guards")) await check("linux-mount: the mount table is read as a tree, so a stacked mount hides what it covers", async () => {
    const { publicationSite, readMounts } = await import("../dist/services/operations/headlessCreateProtection.js");
    // Parent ids are read, and octal escapes are undone once: \134 is a backslash, not the start of \040.
    const [parsed] = readMounts("36 35 98:0 /mnt\\040root /my\\040vault/A\\134040b rw,noatime master:1 - ext3 /dev/root rw\n");
    assert.deepEqual({ ...parsed }, { id: 36, parentId: 35, device: "98:0", root: "/mnt root", point: "/my vault/A\\040b" });
    // /data/work/agents is bound at /vault/Agents. As the kernel lists them, a
    // mount on a point that is already a mount point is a child of the mount it covers.
    const base = [
      { id: 1, parentId: 0, device: "0:1", root: "/", point: "/" },
      { id: 2, parentId: 1, device: "8:1", root: "/data/vault", point: "/vault" },
      { id: 3, parentId: 1, device: "8:2", root: "/data/work", point: "/work" },
      { id: 4, parentId: 2, device: "8:2", root: "/data/work/agents", point: "/vault/Agents" },
    ];
    const outcome = extra => {
      try { publicationSite("linux-mount", "/vault", "/vault/Agents", "Agents", "/work/.staging", "linux", () => [...base, ...extra]); return "started"; }
      catch (error) { return `${error?.details?.reasonCode}: ${error?.message}`; }
    };
    // The last check reads the disk, where /work/agents does not exist: reaching it
    // means every check of the mount table passed.
    const healthy = /^headless_create_protection_missing: The allowed directory's mount source could not be reached/u;
    const twice = /^headless_create_source_mounted_twice:/u;
    const hidden = /^headless_create_protection_missing: With linux-mount, each allowed directory must be a mount point that this server sees/u;
    const cases = [
      ["no other mount", [], healthy],
      ["a view outside the vault", [{ id: 5, parentId: 1, device: "8:2", root: "/data/work/agents", point: "/mnt/elsewhere" }], healthy],
      // /vault/Outside shows /data/work, its agents part is covered by a tmpfs,
      // then /data/work is mounted again on /vault/Outside: the tmpfs is hidden
      // with the mount it was on, and /vault/Outside/agents shows the source.
      ["a second view stacked over a covered one", [
        { id: 5, parentId: 2, device: "8:2", root: "/data/work", point: "/vault/Outside" },
        { id: 6, parentId: 5, device: "0:99", root: "/", point: "/vault/Outside/agents" },
        { id: 7, parentId: 5, device: "8:2", root: "/data/work", point: "/vault/Outside" }], twice],
      ["the same, both mounts listed under the vault", [
        { id: 5, parentId: 2, device: "8:2", root: "/data/work", point: "/vault/Outside" },
        { id: 6, parentId: 5, device: "0:99", root: "/", point: "/vault/Outside/agents" },
        { id: 7, parentId: 2, device: "8:2", root: "/data/work", point: "/vault/Outside" }], twice],
      // A view of the source at /vault/Outside/Mirror, hidden by a tmpfs mounted on /vault/Outside afterwards.
      ["a view hidden by a mount on one of its parents", [
        { id: 5, parentId: 2, device: "8:2", root: "/data/work/agents", point: "/vault/Outside/Mirror" },
        { id: 6, parentId: 2, device: "0:99", root: "/", point: "/vault/Outside" }], healthy],
      ["a view hidden by a mount stacked on it", [
        { id: 5, parentId: 2, device: "8:2", root: "/data/work/agents", point: "/vault/Outside/Mirror" },
        { id: 6, parentId: 5, device: "0:99", root: "/", point: "/vault/Outside/Mirror" }], healthy],
      // A mount stacked on the vault hides the allowed directory's mount.
      ["the allowed directory hidden by a mount on the vault", [{ id: 5, parentId: 2, device: "0:98", root: "/", point: "/vault" }], hidden],
    ];
    for (const [label, extra, expected] of cases) assert.match(outcome(extra), expected, label);
  });

  if (wanted("guards")) await check("a staging directory visible inside the vault through another mount is refused", async () => {
    const { publicationSite } = await import("../dist/services/operations/headlessCreateProtection.js");
    // /data/work/agents is bound at /vault/Agents; the staging directory is /work/.staging, on the same volume.
    const base = [
      { id: 1, parentId: 0, device: "0:1", root: "/", point: "/" },
      { id: 2, parentId: 1, device: "8:1", root: "/data/vault", point: "/vault" },
      { id: 3, parentId: 1, device: "8:2", root: "/data/work", point: "/work" },
      { id: 4, parentId: 2, device: "8:2", root: "/data/work/agents", point: "/vault/Agents" },
    ];
    const outcome = (protection, extra) => {
      try { publicationSite(protection, "/vault", "/vault/Agents", "Agents", "/work/.staging/binding", "linux", () => [...base, ...extra]); return "started"; }
      catch (error) { return `${error?.details?.reasonCode}: ${error?.message}`; }
    };
    const healthy = /^headless_create_protection_missing: The allowed directory's mount source could not be reached/u;
    const visible = /^headless_create_staging_invalid:/u;
    const cases = [
      ["no other mount", [], healthy],
      ["the staging directory bound inside the vault", [{ id: 5, parentId: 2, device: "8:2", root: "/data/work/.staging", point: "/vault/Outside/Staging" }], visible],
      ["the private directory itself bound inside the vault", [{ id: 5, parentId: 2, device: "8:2", root: "/data/work/.staging/binding", point: "/vault/Outside/Binding" }], visible],
      // The covered view: the source's parent at /vault/Outside/Work, its agents part under a tmpfs, .staging still visible.
      ["the staging volume bound inside the vault, the source covered", [
        { id: 5, parentId: 2, device: "8:2", root: "/data/work", point: "/vault/Outside/Work" },
        { id: 6, parentId: 5, device: "0:99", root: "/", point: "/vault/Outside/Work/agents" }], visible],
      ["a view of the staging directory hidden by a mount on one of its parents", [
        { id: 5, parentId: 2, device: "8:2", root: "/data/work/.staging", point: "/vault/Outside/Hidden/Staging" },
        { id: 6, parentId: 2, device: "0:99", root: "/", point: "/vault/Outside/Hidden" }], healthy],
      ["a view of the staging directory outside the vault", [{ id: 5, parentId: 1, device: "8:2", root: "/data/work/.staging", point: "/mnt/staging" }], healthy],
    ];
    for (const [label, extra, expected] of cases) assert.match(outcome("linux-mount", extra), expected, label);
    // The laboratory mode on Linux refuses it too.
    assert.match(outcome("unprotected-lab", cases[1][1]), visible, "unprotected-lab");
  });

  if (wanted("surface")) await check("a publication session exposes note creation and no other writer", async () => {
    const instance = await server({ OPERON_MUTATIONS_ENABLED: "true" });
    try {
      const exposed = await names(instance);
      assert.ok(exposed.has("obsidian_note_create_apply") && exposed.has("obsidian_note_create_status"));
      const writers = ["obsidian_note_replace_apply", "obsidian_text_patch_apply", "obsidian_frontmatter_patch_apply",
        "obsidian_note_move_apply", "obsidian_note_delete_apply", "bases_create_apply", "bases_rows_patch_apply",
        "obsidian_canvas_create_apply", "asset_import_apply", "external_move_apply", "operon_create_task", "operon_update_task",
        "obsidian_update_note", "obsidian_search_replace", "obsidian_manage_frontmatter", "obsidian_admin_filesystem",
        "obsidian_delete_note", "obsidian_move_note", "bases_upsert_rows", "obsidian_note_create_recover"];
      for (const name of writers) {
        assert.ok(!exposed.has(name), name + " is exposed");
        const result = await call(instance, name, {});
        assert.ok(result.error, name);
        if (name !== "obsidian_note_create_recover") assert.equal(result.body.error?.details?.reasonCode, "headless_publication_create_only", name);
      }
    } finally { await instance.close(); }
    const inert = await server({ OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "" });
    try {
      assert.ok(!(await names(inert)).has("obsidian_note_create_apply"), "no apply without the opt-in");
      const planned = (await plan(inert, "Allowed/Inert.md", key("inert"))).body;
      assert.equal(planned.applyAllowed, false);
    } finally { await inert.close(); }
  });

  const live = await server();
  try {
    if (wanted("functional")) await check("a sealed creation is published by one link and verified", async () => {
      const before = await inventory();
      const { planned, applied, id } = await committedCreation(live, "Allowed/Sub/First.md", "First note.\n");
      assert.equal(applied.outcome, "committed", JSON.stringify(applied));
      assert.equal(applied.postflight?.status, "verified");
      assert.equal(applied.effectProof?.kind, "headless-note-create");
      const written = await bytes("Allowed/Sub/First.md");
      assert.equal(published(planned, written), applied.expectedContentSha256, "the application's receipt names the published bytes");
      assert.match(written.toString("utf8"), /First note\./u);
      assert.equal((await stat(path.join(vault, "Allowed/Sub/First.md"))).nlink, 1, "the private name is gone");
      assert.deepEqual(await residue(), []);
      const after = await inventory();
      assert.deepEqual(after.filter(row => !before.some(old => old[0] === row[0])).map(row => row[0]), ["Allowed/Sub/First.md"]);
      // The same key returns the recorded outcome and changes nothing.
      const again = (await apply(live, planned, id)).body;
      assert.equal(again.outcome, "committed");
      assert.deepEqual(await inventory(), after);
      // A note removed after its creation is never created again.
      await unlink(path.join(vault, "Allowed/Sub/First.md"));
      assert.equal((await apply(live, planned, id)).body.outcome, "committed");
      assert.equal((await status(live, planned)).body.outcome, "committed");
      assert.equal(await bytes("Allowed/Sub/First.md"), undefined, "a settled key never relaunches");
      const replanned = (await plan(live, "Allowed/Sub/First.md", id, "First note.\n")).body;
      assert.equal(replanned.planRef, planned.planRef, "the same key names the same plan");
    });

    if (wanted("functional")) await check("both completion modes publish once and settle before answering", async () => {
      // Publication is settled under the vault lock before the answer: never pending, so verified has nothing to wait for.
      for (const completionMode of ["deferred", "verified"]) {
        const relative = `Allowed/Sub/Completion-${completionMode}.md`, id = key("mode-" + completionMode);
        const planned = (await plan(live, relative, id, "Completion mode.\n")).body;
        assert.ok(planned.planRef && planned.applyAllowed, JSON.stringify(planned));
        const refused = await apply(live, planned, id, { completionMode: "eventually" }).catch(error => ({ error: true, body: String(error) }));
        assert.equal(refused.error, true, "an unknown completionMode is refused");
        assert.equal(await bytes(relative), undefined, "a refused completionMode publishes nothing");
        const applied = (await apply(live, planned, id, { completionMode })).body;
        assert.equal(applied.outcome, "committed", JSON.stringify(applied));
        assert.deepEqual(applied.postflight, { status: "verified" }, completionMode);
        assert.equal(applied.effectProof?.kind, "headless-note-create");
        assert.ok(await bytes(relative), "published once");
        const seen = (await status(live, planned)).body;
        assert.equal(seen.outcome, "committed"); assert.deepEqual(seen.postflight, { status: "verified" });
      }
      assert.deepEqual(await residue(), []);
    });

    if (wanted("refusals")) await check("refusals publish nothing and leave no private file", async () => {
      const before = await inventory();
      assert.equal(reasonOf(await plan(live, "Allowed/Existing.md", key("exists"))), "headless_create_target_exists");
      assert.equal(reasonOf(await plan(live, "Outside/New.md", key("outside"))), "headless_markdown_publish_path_forbidden");
      assert.equal(reasonOf(await plan(live, "Allowed-old/New.md", key("near"))), "headless_markdown_publish_path_forbidden");
      // Appeared between plan and apply.
      const id = key("appeared");
      const planned = (await plan(live, "Allowed/Appeared.md", id)).body;
      await writeFile(path.join(vault, "Allowed/Appeared.md"), "Someone else.\n");
      const appeared = await apply(live, planned, id);
      assert.equal(appeared.body.outcome, "conflict", JSON.stringify(appeared.body));
      assert.equal((await bytes("Allowed/Appeared.md")).toString(), "Someone else.\n");
      await unlink(path.join(vault, "Allowed/Appeared.md"));
      // Sync running: the plan stays valid and is applied once Sync is idle.
      const later = key("sync");
      const waiting = (await plan(live, "Allowed/Later.md", later)).body;
      await freshReceipt({ state: "running" });
      const refused = (await apply(live, waiting, later)).body;
      assert.equal(refused.outcome, null, JSON.stringify(refused));
      assert.equal(refused.refusal?.reasonCode, "headless_markdown_sync_running_retry");
      assert.equal(refused.nextAction, "apply");
      assert.equal(await bytes("Allowed/Later.md"), undefined);
      await freshReceipt();
      // A newer pull of the same vault and client keeps the seal valid; absence is checked again under the lock.
      assert.equal((await apply(live, waiting, later)).body.outcome, "committed", "a newer pull keeps the plan valid");
      assert.ok(await bytes("Allowed/Later.md"));
      // An older pull than the sealed one refuses before any effect.
      const older = key("older");
      const sealedOlder = (await plan(live, "Allowed/Older.md", older)).body;
      await freshReceipt({ lastSuccessfulPull: { startedAt: new Date(Date.now() - 60_000).toISOString(), completedAt: new Date(Date.now() - 59_000).toISOString() } });
      const outdated = (await apply(live, sealedOlder, older)).body;
      assert.notEqual(outdated.outcome, "committed", JSON.stringify(outdated));
      assert.equal(await bytes("Allowed/Older.md"), undefined);
      // A stale receipt refuses before any effect.
      const stale = key("stale");
      await freshReceipt();
      const sealed = (await plan(live, "Allowed/Stale.md", stale)).body;
      await freshReceipt({ heartbeatAt: new Date(Date.now() - 3_600_000).toISOString() });
      const blocked = (await apply(live, sealed, stale)).body;
      assert.notEqual(blocked.outcome, "committed");
      assert.equal(await bytes("Allowed/Stale.md"), undefined);
      await freshReceipt();
      assert.deepEqual((await inventory()).filter(row => row[0] !== "Allowed/Later.md" && row[0] !== "Allowed/"),
        before.filter(row => row[0] !== "Allowed/"));
      assert.deepEqual(await residue(), []);
    });

    if (wanted("race-eexist")) await check("a name taken just before the link: conflict, private file removed", async () => {
      const id = key("eexist");
      const planned = (await plan(live, "Allowed/Race.md", id)).body;
      await writeFile(path.join(faults, "eexist"), "Competitor.\n");
      const raced = (await apply(live, planned, id)).body;
      assert.equal(raced.outcome, "conflict", JSON.stringify(raced));
      assert.equal(raced.refusal?.reasonCode, "headless_create_target_exists");
      assert.equal((await bytes("Allowed/Race.md")).toString(), "Competitor.\n", "the competitor's note is untouched");
      assert.equal((await stat(path.join(vault, "Allowed/Race.md"))).nlink, 1);
      assert.deepEqual(await residue(), []);
      assert.equal(existsSync(path.join(faults, "eexist")), false, "the fault ran");
    });

    if (wanted("cleanup-pending")) for (const code of ["EBUSY", "EACCES", "EPERM"]) {
      await check(`a private file that cannot be removed (${code}) is never committed`, async () => {
        const id = key("busy");
        const planned = (await plan(live, `Allowed/Busy-${code}.md`, id)).body;
        await writeFile(path.join(faults, "unlink-error"), code);
        try {
          const pending = (await apply(live, planned, id)).body;
          assert.equal(pending.outcome, "outcome_unknown", JSON.stringify(pending));
          assert.equal(pending.refusal?.reasonCode, "publication_private_cleanup_pending");
          assert.equal(pending.nextAction, "status");
          const still = (await status(live, planned)).body;
          assert.equal(still.outcome, "outcome_unknown");
          assert.equal((await stat(path.join(vault, `Allowed/Busy-${code}.md`))).nlink, 2);
        } finally { await unlink(path.join(faults, "unlink-error")); }
        const settled = (await status(live, planned)).body;
        assert.equal(settled.outcome, "committed", JSON.stringify(settled));
        assert.equal((await stat(path.join(vault, `Allowed/Busy-${code}.md`))).nlink, 1);
        assert.deepEqual(await residue(), []);
      });
    }
  } finally { await live.close(); }

  if (wanted("two-instances")) await check("two instances with different state directories share one vault lock", async () => {
    await freshReceipt();
    const marker = path.join(scratch, "pause.marker");
    const contended = path.join(scratch, "contended.marker");
    const otherState = path.join(scratch, "state-b");
    const otherStaging = path.join(scratch, "staging-b");
    const first = await server({ OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE: "before_exchange:" + marker });
    const second = await server({ LOCALAPPDATA: otherState, XDG_STATE_HOME: otherState, OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: otherStaging,
      OPTIMIKE_TEST_HEADLESS_LOCK_CONTENDED: contended });
    try {
      const one = key("one"), two = key("two");
      const planOne = (await plan(first, "Allowed/One.md", one)).body;
      const planTwo = (await plan(second, "Allowed/Two.md", two)).body;
      const applyOne = apply(first, planOne, one);
      for (let wait = 0; !existsSync(marker); wait++) { assert.ok(wait < 1_500, "the first creation reached its pause"); await delay(20); }
      // Only the paused first worker holds the lock from here on.
      await rm(contended, { force: true });
      let answered = false;
      const applyTwo = apply(second, planTwo, two);
      applyTwo.then(() => { answered = true; }, () => { answered = true; });
      // The event itself, not a delay: the second worker met the lock the first one holds.
      for (let wait = 0; !existsSync(contended); wait++) { assert.ok(wait < 1_500, "the second instance met the held vault lock"); await delay(20); }
      assert.equal(answered, false, "the second instance waits for the vault lock");
      assert.equal(await bytes("Allowed/Two.md"), undefined);
      await unlink(marker);
      assert.equal((await applyOne).body.outcome, "committed");
      let last = (await applyTwo).body;
      if (last.outcome !== "committed") last = (await apply(second, planTwo, two)).body;
      assert.equal(last.outcome, "committed", JSON.stringify(last));
      assert.deepEqual(await residue(), []);
      assert.deepEqual(await readdir(path.join(otherStaging)).then(async dirs => (await Promise.all(dirs.map(dir => readdir(path.join(otherStaging, dir))))).flat()), []);
    } finally { await rm(marker, { force: true }); await rm(contended, { force: true }); await first.close(); await second.close(); }
  });

  if (wanted("sync-started")) await check("Sync starts between the two admissions: nothing is linked, the dated plan is refused and a new plan applies later", async () => {
    await freshReceipt();
    const marker = path.join(scratch, `pause-${++sequence}.marker`);
    const relative = "Allowed/Sync-started.md";
    const id = key("sync-started");
    let planned;
    const instance = await server({ OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE: "stage_written:" + marker });
    try {
      planned = (await plan(instance, relative, id)).body;
      assert.ok(planned.planRef, JSON.stringify(planned));
      const applying = apply(instance, planned, id);
      for (let wait = 0; !existsSync(marker); wait++) { assert.ok(wait < 1_500, "the creation reached stage_written"); await delay(20); }
      // The first admission passed; Sync is running at the last one.
      await freshReceipt({ state: "running" });
      await unlink(marker);
      // The worker had dated the bytes: a plan is dated once, so it is refused, with the proof that nothing was linked.
      const refused = (await applying).body;
      assert.equal(refused.outcome, "rejected", JSON.stringify(refused));
      assert.equal(refused.refusal?.reasonCode, "dated_attempt_stopped");
      assert.equal(refused.refusal?.mutationMayHaveApplied, false);
    } finally { await rm(marker, { force: true }); await instance.close(); }
    assert.equal(await bytes(relative), undefined);
    assert.deepEqual(await residue(), []);
    assert.deepEqual(creations().filter(row => row.path === relative).map(row => [row.state, row.verdict]), [["settled", "not_published"]]);
    await freshReceipt();
    const again = await server();
    try {
      const id2 = key("sync-started-again");
      const replanned = (await plan(again, relative, id2)).body;
      assert.ok(replanned.planRef, JSON.stringify(replanned));
      const applied = (await apply(again, replanned, id2)).body;
      assert.equal(applied.outcome, "committed", JSON.stringify(applied));
    } finally { await again.close(); }
    assert.ok((await bytes(relative)).toString().endsWith("New note.\n"), "the sealed note is published");
    assert.deepEqual(await residue(), []);
  });

  if (wanted("collision-before-link")) await check("a sibling with an NBSP appears just before the link: never committed", async () => {
    const folder = path.join(vault, "Allowed/Nbsp");
    await mkdir(folder, { recursive: true });
    const { applied, settled } = await paused("before_exchange", "Allowed/Nbsp/Note 1.md",
      () => writeFile(path.join(folder, "Note\u00a01.md"), "Twin.\n", { flag: "wx" }));
    assert.equal(applied.outcome, "failed", JSON.stringify(applied));
    assert.equal(applied.refusal?.reasonCode, "publication_name_collision");
    assert.equal(settled.outcome, "failed", JSON.stringify(settled));
    assert.deepEqual((await readdir(folder)).sort(), ["Note 1.md", "Note\u00a01.md"], "nothing is removed from the vault");
    assert.deepEqual(await residue(), []);
  });

  if (wanted("collision-late")) for (const [label, twin] of [["another Unicode form", "Cafe\u0301Late.md"], ["another letter case", "caf\u00e9late.md"]]) {
    await check(`a sibling with ${label} appears after the verification: never committed`, async () => {
      const relative = `Allowed/Late-${twin.length}-${label.length}`;
      const folder = path.join(vault, relative);
      await mkdir(folder, { recursive: true });
      let twinCreated = true;
      const { applied, settled } = await paused("publish_before_clear", `${relative}/Caf\u00e9Late.md`, async () => {
        try { await writeFile(path.join(folder, twin), "Twin.\n", { flag: "wx" }); } catch (error) {
          // A case-insensitive volume gives the same file: no second name, nothing to detect.
          if (error.code !== "EEXIST") throw error;
          twinCreated = false;
        }
      });
      if (!twinCreated) {
        skip(`${label}: ${label === "another Unicode form" ? "this volume keeps one name for two Unicode forms" : "this volume folds letter case"}`);
        assert.equal(applied.outcome, "committed", JSON.stringify(applied));
        return;
      }
      assert.equal(applied.outcome, "failed", JSON.stringify(applied));
      assert.equal(applied.refusal?.reasonCode, "publication_name_collision");
      assert.equal(settled.outcome, "failed");
      assert.equal((await readdir(folder)).length, 2, "nothing is removed from the vault");
      assert.deepEqual(await residue(), []);
    });
  }

  if (wanted("unicode-parent")) await check("under a parent named in NFD or with an NBSP, the note is committed and recorded as on disk", async () => {
    await freshReceipt();
    const instance = await server();
    try {
      for (const [disk, requested] of [["Allowed/Cafe\u0301", "Allowed/Caf\u00e9"], ["Allowed/Projet\u00a01", "Allowed/Projet 1"]]) {
        await mkdir(path.join(vault, disk), { recursive: true });
        const { planned, applied } = await committedCreation(instance, `${requested}/Note.md`, "Unicode parent.\n");
        assert.equal(applied.outcome, "committed", disk + " " + JSON.stringify(applied));
        assert.equal((await readdir(path.join(vault, disk))).join(), "Note.md");
        assert.equal((await status(instance, planned)).body.outcome, "committed");
        assert.ok(creations().some(row => row.path === `${disk}/Note.md` && row.state === "settled"), "the journal names the disk spelling");
      }
      assert.deepEqual(await residue(), []);
    } finally { await instance.close(); }
  });

  if (wanted("crash")) for (const whole of [true, false]) for (const [point, expected] of Object.entries(TABLE)) {
    await check(`crash at ${point} (${whole ? "server and worker" : "worker"}): ${expected.outcome}`, async () => {
      const relative = `Allowed/Crash-${point}-${whole ? "s" : "w"}.md`;
      const { planned, first } = await interrupted(point, relative, whole);
      if (!whole && first.outcome && first.outcome !== "outcome_unknown") assert.equal(first.outcome, expected.outcome, JSON.stringify(first));
      if (expected.outcome !== "committed") assert.notEqual(first.outcome, "committed");
      const { first: settled, second } = await settleWithFreshServer(planned);
      assert.equal(settled.outcome, expected.outcome, JSON.stringify(settled));
      if (expected.reason) assert.equal(settled.refusal?.reasonCode, expected.reason);
      assert.deepEqual(second, settled, "status is idempotent");
      assert.equal((await bytes(relative)) !== undefined, expected.note);
      if (expected.note) assert.equal((await stat(path.join(vault, relative))).nlink, 1);
      assert.deepEqual(await residue(), [], "no private residue");
      const row = creations().find(item => item.path === relative || item.id === undefined);
      if (row) assert.equal(row.state, "settled");
    });
  }

  if (wanted("staging-moved")) await check("a private file moved into the vault is never answered as not published", async () => {
    const relative = "Allowed/Staging-moved.md";
    const { planned } = await interrupted("before_link", relative);
    const stages = await residue();
    assert.equal(stages.length, 1, "one private file before status");
    const [binding, stageName] = stages[0].split(path.sep);
    // Another process moves the private directory into an allowed directory.
    const moved = path.join(vault, "Allowed", "Moved-staging");
    await rename(path.join(staging, binding), moved);
    try {
      const { first: settled, second } = await settleWithFreshServer(planned);
      assert.equal(settled.outcome, "failed", JSON.stringify(settled));
      assert.equal(settled.refusal?.reasonCode, "publication_private_file_in_vault");
      assert.equal(settled.refusal?.mutationMayHaveApplied, true);
      assert.equal(settled.effectProof?.details?.path, `Allowed/Moved-staging/${stageName}`, JSON.stringify(settled.effectProof));
      assert.equal(settled.effectProof?.digest, sha(await readFile(path.join(moved, stageName))));
      assert.deepEqual(second, settled, "status is idempotent");
      assert.ok(existsSync(path.join(moved, stageName)), "nothing is removed from the vault");
      assert.equal(await bytes(relative), undefined, "nothing was linked");
    } finally { await rm(moved, { recursive: true, force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("staging-moved")) await check("a private file moved away before its removal: never committed", async () => {
    const relative = "Allowed/Cleanup-moved.md";
    const aside = path.join(scratch, "staging-aside");
    let stageName;
    const { applied, settled } = await paused("publish_before_clear", relative, async () => {
      const [binding] = await readdir(staging);
      await rename(path.join(staging, binding), aside);
      await mkdir(path.join(staging, binding));
      [stageName] = await readdir(aside);
    });
    try {
      assert.equal(applied.outcome, "failed", JSON.stringify(applied));
      assert.equal(applied.refusal?.reasonCode, "publication_private_file_not_removed");
      assert.equal(applied.effectProof?.details?.name, stageName, JSON.stringify(applied.effectProof));
      assert.equal(applied.effectProof?.details?.path, null);
      assert.equal(settled.outcome, "failed");
      assert.equal((await stat(path.join(vault, relative))).nlink, 2, "the private file still exists");
    } finally { await rm(aside, { recursive: true, force: true }); }
  });

  if (wanted("staging-moved")) await check("a distinct copy of the private file in the vault is never presented as it, nor to be removed", async () => {
    const relative = "Allowed/Copied-away.md";
    const { planned } = await interrupted("before_link", relative, true, "Copied private bytes.\n");
    const [binding, stageName] = (await residue())[0].split(path.sep);
    // Another process moves the private file away and leaves a copy (another inode, same bytes) in the vault.
    const aside = path.join(scratch, "copied-aside-" + stageName);
    const copy = path.join(vault, "Allowed", "Copied-private.md");
    await rename(path.join(staging, binding, stageName), aside);
    await writeFile(copy, await readFile(aside));
    try {
      assert.notEqual((await stat(copy)).ino, (await stat(aside)).ino);
      const { first: settled, second } = await settleWithFreshServer(planned);
      assert.equal(settled.outcome, "failed", JSON.stringify(settled));
      assert.equal(settled.refusal?.reasonCode, "publication_private_file_missing");
      assert.equal(settled.effectProof, null, "a copy is not the private file: " + JSON.stringify(settled.effectProof));
      assert.doesNotMatch(settled.refusal?.message ?? "", /remove/iu);
      assert.deepEqual(second, settled, "status is idempotent");
      assert.ok(existsSync(copy), "nothing is removed from the vault");
    } finally { await rm(copy, { force: true }); await rm(aside, { force: true }); }
    assert.deepEqual(await residue(), []);
  });

  /** The settled answer names the private file found in the vault, which stays there. */
  const assertInVault = async (settled, planted) => {
    assert.equal(settled.outcome, "failed", JSON.stringify(settled));
    assert.equal(settled.refusal?.reasonCode, "publication_private_file_in_vault");
    assert.equal(settled.refusal?.mutationMayHaveApplied, true);
    assert.equal(settled.effectProof?.details?.path, path.relative(vault, planted).split(path.sep).join("/"), JSON.stringify(settled.effectProof));
    assert.equal(settled.effectProof?.digest, sha(await readFile(planted)));
    assert.ok(existsSync(planted), "nothing is removed from the vault");
  };

  if (wanted("private-in-vault")) await check("staged, then a second name of the private file in the vault: never answered as not published", async () => {
    const relative = "Allowed/Staged-linked.md";
    const { planned } = await interrupted("before_link", relative);
    const stages = await residue();
    assert.equal(stages.length, 1, "one private file before status");
    const [binding, stageName] = stages[0].split(path.sep);
    // Another process gives the recorded private file a name in the vault.
    const planted = path.join(vault, "Allowed", stageName);
    await link(path.join(staging, binding, stageName), planted);
    try {
      const { first: settled, second } = await settleWithFreshServer(planned);
      await assertInVault(settled, planted);
      assert.deepEqual(second, settled, "status is idempotent");
      assert.equal(await bytes(relative), undefined, "nothing was linked");
    } finally { await rm(planted, { force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("private-in-vault")) await check("intent, then the private file in the vault and another file under its private name: never answered as not published", async () => {
    const relative = "Allowed/Intent-planted.md";
    const { planned } = await interrupted("after_intent", relative);
    const row = creations().find(item => item.path === relative);
    assert.equal(row?.state, "intent", JSON.stringify(row));
    const [binding] = await readdir(staging);
    // The private file landed in the vault; an ordinary file holds its private name.
    const planted = path.join(vault, "Allowed", row.stage_name);
    await writeFile(planted, "Interrupted note.\n");
    await writeFile(path.join(staging, binding, row.stage_name), "Unrelated.\n");
    try {
      const { first: settled, second } = await settleWithFreshServer(planned);
      await assertInVault(settled, planted);
      assert.deepEqual(second, settled, "status is idempotent");
    } finally { await rm(planted, { force: true }); await rm(path.join(staging, binding, row.stage_name), { force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("private-in-vault")) await check("link refused while Sync runs, then a second name of the private file in the vault: never withdrawn", async () => {
    await freshReceipt();
    const marker = path.join(scratch, `pause-${++sequence}.marker`);
    const relative = "Allowed/Refused-linked.md";
    const id = key("refused-linked");
    const instance = await server({ OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE: "stage_written:" + marker });
    let planted;
    try {
      const planned = (await plan(instance, relative, id)).body;
      assert.ok(planned.planRef, JSON.stringify(planned));
      const applying = apply(instance, planned, id);
      for (let wait = 0; !existsSync(marker); wait++) { assert.ok(wait < 1_500, "the creation reached stage_written"); await delay(20); }
      // Sync runs at the last admission, and the private file cannot be removed yet.
      await freshReceipt({ state: "running" });
      await writeFile(path.join(faults, "unlink-error"), "EBUSY");
      await unlink(marker);
      const pending = (await applying).body;
      assert.equal(pending.outcome, "outcome_unknown", JSON.stringify(pending));
      assert.equal(creations().find(item => item.path === relative)?.state, "link_refused");
      const [stage] = await residue();
      planted = path.join(vault, "Allowed", path.basename(stage));
      await link(path.join(staging, stage), planted);
      await unlink(path.join(faults, "unlink-error"));
      await freshReceipt();
      const settled = (await status(instance, planned)).body;
      await assertInVault(settled, planted);
      assert.deepEqual((await status(instance, planned)).body, settled, "status is idempotent");
      assert.equal(await bytes(relative), undefined, "nothing was linked");
    } finally {
      await rm(marker, { force: true }); await rm(path.join(faults, "unlink-error"), { force: true });
      if (planted) await rm(planted, { force: true });
      await instance.close();
      await freshReceipt();
    }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("private-in-vault")) await check("a vault directory that cannot be read: the creation stays unknown, never answered as not published", async () => {
    const relative = "Allowed/Unreadable.md";
    const { planned } = await interrupted("before_link", relative);
    const [binding, stageName] = (await residue())[0].split(path.sep);
    // The private directory is moved into the vault, under a directory the server cannot list.
    const unreadable = path.join(vault, "Allowed", "Unreadable-dir");
    await rename(path.join(staging, binding), unreadable);
    await writeFile(path.join(faults, "readdir-error"), unreadable);
    try {
      const instance = await server();
      try {
        const unknown = (await status(instance, planned)).body;
        assert.equal(unknown.outcome, "outcome_unknown", JSON.stringify(unknown));
        assert.equal(unknown.refusal?.reasonCode, "publication_private_file_search_incomplete");
        await unlink(path.join(faults, "readdir-error"));
        await assertInVault((await status(instance, planned)).body, path.join(unreadable, stageName));
      } finally { await instance.close(); }
    } finally { await rm(path.join(faults, "readdir-error"), { force: true }); await rm(unreadable, { recursive: true, force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("private-in-vault")) await check("a symbolic link named like the private file is never read as it", async () => {
    const relative = "Allowed/Symlinked.md";
    const { planned } = await interrupted("before_link", relative);
    const [stage] = await residue();
    const outside = path.join(scratch, "outside-" + path.basename(stage));
    await rename(path.join(staging, stage), outside);
    const planted = path.join(vault, "Allowed", path.basename(stage));
    try {
      try { await symlink(outside, planted, "file"); } catch (error) {
        if (error.code !== "EPERM") throw error;
        skip("a symbolic link named like the private file: this account cannot create symbolic links");
        await settleWithFreshServer(planned);
        return;
      }
      const { first: settled } = await settleWithFreshServer(planned);
      // The private file left the private directory: never "not published" (A4).
      assert.equal(settled.outcome, "failed", JSON.stringify(settled));
      assert.equal(settled.refusal?.reasonCode, "publication_private_file_missing");
      // A receipt says "no proof" with effectProof: null (see test-note-create-m4).
      assert.equal(settled.effectProof, null, "the symbolic link is never read as the private file");
      assert.ok((await lstat(planted)).isSymbolicLink(), "nothing is removed from the vault");
    } finally { await rm(planted, { force: true }); await rm(outside, { force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("private-in-vault")) await check("a second name of the private file in the vault just before the link: never linked, never committed", async () => {
    const relative = "Allowed/Exchange-linked.md";
    let planted;
    try {
      const { applied, settled } = await paused("before_exchange", relative, async () => {
        const [stage] = await residue();
        planted = path.join(vault, "Allowed", path.basename(stage));
        await link(path.join(staging, stage), planted);
      });
      await assertInVault(applied, planted);
      assert.equal(settled.outcome, "failed", JSON.stringify(settled));
      assert.equal(settled.refusal?.reasonCode, "publication_private_file_in_vault");
      assert.equal(await bytes(relative), undefined, "the server linked nothing");
    } finally { if (planted) await rm(planted, { force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("private-in-vault")) await check("the private file replaced just before the link: the foreign file is never linked", async () => {
    const relative = "Allowed/Exchange-replaced.md";
    const aside = path.join(scratch, "exchange-aside");
    let stagePath;
    try {
      const { applied, settled } = await paused("before_exchange", relative, async () => {
        const [stage] = await residue();
        stagePath = path.join(staging, stage);
        await rename(stagePath, aside);
        await writeFile(stagePath, "Foreign bytes.\n");
      });
      assert.equal(await bytes(relative), undefined, "the server linked nothing");
      assert.equal(applied.outcome, "failed", JSON.stringify(applied));
      assert.equal(applied.refusal?.reasonCode, "publication_private_file_unexpected");
      assert.equal(settled.outcome, "failed");
      assert.equal(readFileSync(stagePath, "utf8"), "Foreign bytes.\n", "a file the server did not write is never removed");
    } finally { if (stagePath) await rm(stagePath, { force: true }); await rm(aside, { force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("private-in-vault")) await check("a second name of the private file in the vault right after the link: never committed", async () => {
    const relative = "Allowed/Exchanged-linked.md";
    let planted;
    try {
      const { applied, settled } = await paused("after_exchange", relative, async () => {
        const [stage] = await residue();
        planted = path.join(vault, "Allowed", path.basename(stage));
        await link(path.join(staging, stage), planted);
      });
      await assertInVault(applied, planted);
      assert.equal(settled.outcome, "failed", JSON.stringify(settled));
      assert.equal(settled.refusal?.reasonCode, "publication_private_file_in_vault");
      assert.ok(existsSync(path.join(vault, relative)), "nothing is removed from the vault");
    } finally { if (planted) await rm(planted, { force: true }); }
    assert.deepEqual(await residue(), []);
  });

  // A second name under ANOTHER name than the private one: only the file's
  // identity (device and inode) ties it to the private file.
  if (wanted("private-in-vault")) await check("a second name of the private file in the vault under another name right after the link: never committed", async () => {
    const relative = "Allowed/Exchanged-other.md";
    const elsewhere = path.join(vault, "Allowed", "Elsewhere");
    const planted = path.join(elsewhere, "innocent-looking.md");
    await mkdir(elsewhere, { recursive: true });
    try {
      const { applied, settled } = await paused("after_exchange", relative, async () => {
        const [stage] = await residue();
        await link(path.join(staging, stage), planted);
      });
      await assertInVault(applied, planted);
      assert.equal(settled.outcome, "failed", JSON.stringify(settled));
      assert.equal(settled.refusal?.reasonCode, "publication_private_file_in_vault");
      assert.equal(settled.effectProof?.details?.path, "Allowed/Elsewhere/innocent-looking.md", JSON.stringify(settled.effectProof));
      assert.ok(existsSync(path.join(vault, relative)), "nothing is removed from the vault");
    } finally { await rm(elsewhere, { recursive: true, force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("private-in-vault")) await check("linking recorded, then a second name of the private file in the vault under another name: named, not 'published then moved'", async () => {
    const relative = "Allowed/Linking-other.md";
    const { planned } = await interrupted("linking_recorded", relative);
    const [stage] = await residue();
    const elsewhere = path.join(vault, "Allowed", "Elsewhere-linking");
    const planted = path.join(elsewhere, "innocent-looking.md");
    await mkdir(elsewhere, { recursive: true });
    await link(path.join(staging, stage), planted);
    try {
      const { first: settled, second } = await settleWithFreshServer(planned);
      await assertInVault(settled, planted);
      assert.deepEqual(second, settled, "status is idempotent");
      assert.equal(await bytes(relative), undefined, "nothing was linked");
    } finally { await rm(elsewhere, { recursive: true, force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("private-in-vault")) await check("linking recorded, then a second name of the private file in the vault: named, not 'published then moved'", async () => {
    const relative = "Allowed/Linking-planted.md";
    const { planned } = await interrupted("linking_recorded", relative);
    const [stage] = await residue();
    const planted = path.join(vault, "Allowed", path.basename(stage));
    await link(path.join(staging, stage), planted);
    try {
      const { first: settled, second } = await settleWithFreshServer(planned);
      await assertInVault(settled, planted);
      assert.deepEqual(second, settled, "status is idempotent");
      assert.equal(await bytes(relative), undefined, "nothing was linked");
    } finally { await rm(planted, { force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("private-in-vault")) await check("linking recorded, then the private file linked outside the vault: unconfirmed, not 'published then moved'", async () => {
    const relative = "Allowed/Linking-outside.md";
    const { planned } = await interrupted("linking_recorded", relative);
    const [stage] = await residue();
    // Another process, not the server, gives the private file a name outside the vault.
    const outside = path.join(scratch, "linking-outside-" + path.basename(stage));
    await link(path.join(staging, stage), outside);
    try {
      const { first: settled, second } = await settleWithFreshServer(planned);
      assert.equal(settled.outcome, "failed", JSON.stringify(settled));
      assert.equal(settled.refusal?.reasonCode, "publication_unconfirmed");
      assert.equal(settled.effectProof, null, JSON.stringify(settled.effectProof));
      assert.deepEqual(second, settled, "status is idempotent");
      assert.equal(await bytes(relative), undefined, "nothing was linked");
    } finally { await rm(outside, { force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("private-in-vault")) await check("staged, then a second name of the private file outside the vault: kept, as the answer says", async () => {
    const relative = "Allowed/Staged-outside.md";
    const { planned } = await interrupted("before_link", relative);
    const [stage] = await residue();
    const outside = path.join(scratch, "outside-" + path.basename(stage));
    await link(path.join(staging, stage), outside);
    try {
      const { first: settled, second } = await settleWithFreshServer(planned);
      assert.equal(settled.outcome, "failed", JSON.stringify(settled));
      assert.equal(settled.refusal?.reasonCode, "publication_private_file_unexpected");
      assert.match(settled.refusal?.message ?? "", /kept/u);
      assert.deepEqual(second, settled, "status is idempotent");
      assert.deepEqual(await residue(), [stage], "the private file the answer says was kept is still there");
      assert.equal(await bytes(relative), undefined, "nothing was linked");
    } finally { await rm(path.join(staging, stage), { force: true }); await rm(outside, { force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("non-optimistic")) await check("PoC-A1: transient ENOENT during vault search stays outcome_unknown, never settles as rejected", async () => {
    const relative = "Allowed/Poc-a1.md";
    const { planned } = await interrupted("before_link", relative, true, "PoC A1 unique sealed content.\n");
    const [binding, stageName] = (await residue())[0].split(path.sep);
    const moved = path.join(vault, "Allowed", "Moved-enoent");
    await rename(path.join(staging, binding), moved);
    await writeFile(path.join(faults, "readdir-enoent"), moved);
    try {
      const instance = await server();
      try {
        const first = (await status(instance, planned)).body;
        assert.equal(first.outcome, "outcome_unknown", JSON.stringify(first));
        assert.equal(first.refusal?.reasonCode, "publication_private_file_search_incomplete");
        const second = (await status(instance, planned)).body;
        await assertInVault(second, path.join(moved, stageName));
      } finally { await instance.close(); }
    } finally { await rm(path.join(faults, "readdir-enoent"), { force: true }); await rm(moved, { recursive: true, force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("non-optimistic")) await check("PoC-A2: private file renamed in the vault is found by identity (staged) and sealed content (intent), never rejected", async () => {
    // Part 1: staged state (device + inode identity, even when renamed)
    const relStaged = "Allowed/Poc-a2-staged.md";
    const { planned: planStaged } = await interrupted("before_link", relStaged, true, "PoC A2 staged unique bytes.\n");
    const [stage] = await residue();
    const renamedStaged = path.join(vault, "Allowed", "Leaked-renamed-staged.md");
    await rename(path.join(staging, stage), renamedStaged);
    try {
      const { first: settled, second } = await settleWithFreshServer(planStaged);
      await assertInVault(settled, renamedStaged);
      assert.deepEqual(second, settled, "status is idempotent");
    } finally { await rm(renamedStaged, { force: true }); }
    assert.deepEqual(await residue(), []);

    // Part 2: intent state (no stageIdentity yet; found by sealed content SHA-256 even when renamed)
    const { runNoteCreation } = await import("../dist/services/operations/headlessNoteCreate.js");
    const { HeadlessOperationJournal } = await import("../dist/services/operations/headlessOperationJournal.js");
    const { vaultIdentity } = await import("../dist/services/operations/filesystemVaultIdentity.js");
    const root = await realpath(vault);
    const binding = vaultIdentity(root);
    const intentCtx = {
      root, binding, journal: path.join(scratch, "intent-a2.sqlite"),
      creation: { protection: "unprotected-lab", staging: await realpath(staging), prefixes: ["Allowed"] },
    };
    const intentBytes = Buffer.from("PoC A2 intent unique sealed bytes.\n", "utf8");
    const intentOpId = sha(Buffer.from("poc-a2-intent-op"));
    const intentStageName = "create-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.tmp";
    new HeadlessOperationJournal(intentCtx).transaction(tx => tx.insertCreation({
      id: intentOpId, path: "Allowed/Poc-a2-intent.md", afterSha256: sha(intentBytes),
      stageName: intentStageName, state: "intent", chain: "dummy-chain", verdict: null, reason: null,
    }));
    const renamedIntent = path.join(vault, "Allowed", "Leaked-renamed-intent.md");
    await writeFile(renamedIntent, intentBytes);
    try {
      const settled = await runNoteCreation(intentCtx, { kind: "reconcile-note-create", operationId: intentOpId, fence: false }, { cancelled: () => false });
      assert.equal(settled.state, "settled", JSON.stringify(settled));
      assert.equal(settled.verdict, "private_file_left", JSON.stringify(settled));
      assert.equal(settled.reason, "publication_private_file_in_vault", JSON.stringify(settled));
      assert.equal(settled.privateFile?.path, "Allowed/Leaked-renamed-intent.md", JSON.stringify(settled));
      assert.equal(settled.privateFile?.sha256, sha(intentBytes));
    } finally { await rm(renamedIntent, { force: true }); await rm(intentCtx.journal, { force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("non-optimistic")) await check("PoC-A3: hard link into the vault between lstat and unlink in removePrivate is still caught after removal, never rejected", async () => {
    const relative = "Allowed/Poc-a3.md";
    const { planned } = await interrupted("before_link", relative, true, "PoC A3 unique sealed content.\n");
    const [stage] = await residue();
    const stageFull = path.join(staging, stage);
    const leaked = path.join(vault, "Allowed", path.basename(stage));
    await writeFile(path.join(faults, "link-before-unlink"), JSON.stringify({ from: stageFull, to: leaked }));
    try {
      const { first: settled, second } = await settleWithFreshServer(planned);
      await assertInVault(settled, leaked);
      assert.deepEqual(second, settled, "status is idempotent");
      assert.equal(await bytes(relative), undefined, "nothing was linked to the sealed path");
    } finally { await rm(path.join(faults, "link-before-unlink"), { force: true }); await rm(leaked, { force: true }); }
    assert.deepEqual(await residue(), []);
  });

  // A4: a vault walk is not a snapshot. A private file moved from a directory
  // not yet read to one already read is never seen, without any read error. A
  // creation stopped before its link, whose private file is in the vault, must
  // never be answered `not_published` (rejected, "nothing published").
  const a4 = async (name, filler) => {
    const { runNoteCreation, stagingDirectory } = await import("../dist/services/operations/headlessNoteCreate.js");
    const { HeadlessOperationJournal } = await import("../dist/services/operations/headlessOperationJournal.js");
    const { vaultIdentity, filesystemIdentity } = await import("../dist/services/operations/filesystemVaultIdentity.js");
    const base = path.join(scratch, name), allowed = path.join(base, "vault", "Allowed");
    for (const directory of ["A-early", "Z-late"]) await mkdir(path.join(allowed, directory), { recursive: true });
    for (const directory of ["staging", "state"]) await mkdir(path.join(base, directory), { recursive: true });
    for (let index = 0; index < filler; index++) {
      const directory = path.join(allowed, "Notes", String(index % 40));
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, `n${index}.md`), `note ${index}\n`);
    }
    const root = await realpath(path.join(base, "vault"));
    const context = { root, binding: vaultIdentity(root), journal: path.join(await realpath(path.join(base, "state")), "a4.sqlite"),
      creation: { protection: "unprotected-lab", staging: await realpath(path.join(base, "staging")), prefixes: ["Allowed"] } };
    stagingDirectory(context, context.creation.staging, [path.join(root, "Allowed")]);
    // A creation stopped before its link (staged, identity recorded) whose
    // private file another process put in Allowed/A-early, as after C19.
    let count = 0;
    const staged = async () => {
      const sealed = Buffer.from(`A4 sealed ${name} ${++count} ${process.hrtime.bigint()}\n`);
      const stageName = `create-${randomUUID()}.tmp`;
      const file = path.join(root, "Allowed", "A-early", stageName);
      await writeFile(file, sealed);
      const entry = await lstat(file, { bigint: true });
      const identity = filesystemIdentity(entry);
      const id = sha(sealed);
      new HeadlessOperationJournal(context).transaction(tx => {
        tx.insertCreation({ id, path: `Allowed/A4-${count}.md`, afterSha256: sha(sealed), stageName, state: "intent", chain: "a4", verdict: null, reason: null });
        tx.advanceCreation(id, "intent", "staged", { stageIdentity: identity, stageVersion: `${identity}:${entry.size}:${entry.mtimeNs}` });
      });
      return { id, stageName, sealed };
    };
    const settle = id => runNoteCreation(context, { kind: "reconcile-note-create", operationId: id, fence: false }, { cancelled: () => false });
    // The sealed bytes anywhere in Allowed/, read after the fact by this test.
    const inVault = async sealed => {
      const found = [];
      const walk = async directory => {
        for (const item of await readdir(directory, { withFileTypes: true })) {
          const full = path.join(directory, item.name);
          if (item.isDirectory()) await walk(full);
          else if (item.isFile() && sha(await readFile(full)) === sha(sealed)) found.push(full);
        }
      };
      await walk(path.join(root, "Allowed"));
      return found;
    };
    return { root, staged, settle, inVault };
  };

  if (wanted("a4")) await check("A4 (deterministic): the private file moved to an already-read directory during the vault walk is never answered not_published", async () => {
    const fs = (await import("node:fs")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const { root, staged, settle, inVault } = await a4("a4-det", 0);
    const { id, stageName, sealed } = await staged();
    const original = fs.promises.readdir;
    let moved = false;
    fs.promises.readdir = async function (directory, ...rest) {
      // When the walk opens A-early, Z-late was already read: the file goes there.
      if (!moved && path.resolve(String(directory)) === path.join(root, "Allowed", "A-early")) {
        moved = true;
        await rename(path.join(root, "Allowed", "A-early", stageName), path.join(root, "Allowed", "Z-late", stageName));
      }
      return original.call(this, directory, ...rest);
    };
    syncBuiltinESMExports();
    let first;
    try { first = await settle(id); } finally { fs.promises.readdir = original; syncBuiltinESMExports(); }
    const second = await settle(id);
    // The experiment took place: the file moved during the walk and is in the vault.
    assert.ok(moved, "the walk read A-early: the move happened during the walk");
    assert.deepEqual(await inVault(sealed), [path.join(root, "Allowed", "Z-late", stageName)], "the sealed bytes are in the vault");
    for (const answer of [first, second]) {
      assert.notEqual(answer.verdict, "not_published", JSON.stringify(answer));
      assert.ok(answer.state === "pending" || answer.verdict === "private_file_left" || answer.verdict === "unconfirmed", JSON.stringify(answer));
    }
  });

  if (wanted("a4")) await check("A4 (real race, no hook): another process moving the private file between two vault directories never gets not_published", async () => {
    const { root, staged, settle, inVault } = await a4("a4-race", windows ? 2000 : 3000);
    const trials = Number(process.env.A4_TRIALS ?? 40);
    // The racer tells the test after its first successful move, so settlement
    // starts while the file is already moving (docs/testing.md rule 6: no sleep).
    const racer = String.raw`const fs = require("fs"); const [a, z, stop] = process.argv.slice(1); let moves = 0;
      const moved = () => { if (++moves === 1) process.send("moving"); };
      while (!fs.existsSync(stop)) { try { fs.renameSync(a, z); moved(); } catch {} try { fs.renameSync(z, a); moved(); } catch {} }
      fs.writeFileSync(stop + ".moves", String(moves)); process.disconnect();`;
    const { spawn } = await import("node:child_process");
    const { once } = await import("node:events");
    const tally = {};
    let unpublishedWithEffect = 0;
    for (let trial = 0; trial < trials; trial++) {
      const { id, stageName, sealed } = await staged();
      const stop = path.join(scratch, `a4-stop-${trial}`);
      const child = spawn(process.execPath, ["-e", racer, path.join(root, "Allowed", "A-early", stageName), path.join(root, "Allowed", "Z-late", stageName), stop],
        { stdio: ["ignore", "ignore", "ignore", "ipc"], env: { ...process.env, NODE_OPTIONS: "" } });
      const exited = new Promise(resolve => { child.on("exit", resolve); child.on("error", resolve); });
      let answer;
      try {
        // Watchdog only for a hung fixture: the first move needs no other event.
        const [ready] = await once(child, "message", { signal: AbortSignal.timeout(60_000) });
        assert.equal(ready, "moving", `trial ${trial}: the racer started moving the private file`);
        answer = await settle(id);
      } finally {
        // Whatever failed above, the racer is stopped and joined: the suite never hangs after FAIL.
        await writeFile(stop, "");
        await exited;
      }
      const moves = Number(readFileSync(stop + ".moves", "utf8"));
      const left = await inVault(sealed);
      // The experiment took place: the racer moved the file, which is still in the vault.
      assert.ok(moves > 0, `trial ${trial}: the racer moved the private file`);
      assert.equal(left.length, 1, `trial ${trial}: the sealed bytes are in the vault`);
      const label = `${answer.state} ${answer.verdict ?? ""} ${answer.reason ?? ""}`.trim();
      tally[label] = (tally[label] ?? 0) + 1;
      if (answer.verdict === "not_published") unpublishedWithEffect++;
      for (const file of left) await rm(file, { force: true });
    }
    console.log("A4 race " + JSON.stringify({ trials, tally, unpublishedWithEffect }));
    assert.equal(unpublishedWithEffect, 0, `not_published while the private file was in the vault: ${JSON.stringify(tally)}`);
  });

  if (wanted("non-optimistic")) await check("MEDIUM-2: stagingDirectory never mkdirs recursively through missing or symlinked parents and never recreates a missing binding during apply", async () => {
    const { stagingDirectory } = await import("../dist/services/operations/headlessNoteCreate.js");
    const { vaultIdentity } = await import("../dist/services/operations/filesystemVaultIdentity.js");
    const root = await realpath(vault);
    const ctx = { root, binding: vaultIdentity(root) };
    const grants = [path.join(root, "Allowed")];
    const isStagingInvalid = error => error?.details?.reasonCode === "headless_create_staging_invalid";
    // 1. Missing nested parent must NOT be created recursively.
    const deepMissing = path.join(scratch, "no-such-parent", "nested-staging");
    assert.throws(() => stagingDirectory(ctx, deepMissing, grants), isStagingInvalid);
    assert.equal(existsSync(path.join(scratch, "no-such-parent")), false, "no parent directory was created recursively");
    // 2. A staging parent that is itself a symlink/junction (even pointing outside the vault) must be refused.
    const realTarget = path.join(scratch, "real-staging-target");
    const linkParent = path.join(scratch, "link-staging-parent");
    await mkdir(realTarget, { recursive: true });
    await symlink(realTarget, linkParent, windows ? "junction" : "dir");
    try {
      assert.throws(() => stagingDirectory(ctx, linkParent, grants), isStagingInvalid);
      assert.deepEqual(await readdir(realTarget), [], "nothing was created through the replaceable link parent");
    } finally { await rm(linkParent, { recursive: true, force: true }); await rm(realTarget, { recursive: true, force: true }); }
    // 3. During apply (after startup), if staging/<binding> is removed, the server refuses instead of calling mkdirSync.
    await freshReceipt();
    const instance = await server();
    try {
      const id = key("m2-missing");
      const planned = (await plan(instance, "Allowed/Medium2.md", id, "Medium2 content.\n")).body;
      assert.ok(planned.planRef, JSON.stringify(planned));
      const [binding] = await readdir(staging);
      const bindingDir = path.join(staging, binding);
      await rm(bindingDir, { recursive: true, force: true });
      const applied = (await apply(instance, planned, id)).body;
      assert.equal(applied.outcome, "rejected", JSON.stringify(applied));
      assert.equal(applied.refusal?.reasonCode, "headless_create_staging_invalid");
      assert.equal(existsSync(bindingDir), false, "apply did not recreate the missing staging directory");
    } finally { await instance.close(); }
    assert.deepEqual(await residue(), []);
  });

  // Two directories of the vault root that Obsidian cannot tell apart, one of
  // them an allowed directory: its source cannot be checked, so nothing starts.
  const twins = ["Écrits", "Écrits"];
  /** Whether this volume keeps one name for two Unicode forms (APFS, for example): probed in the scratch directory, before any twin is made. */
  let unicodeFolds;
  const foldsUnicode = async () => unicodeFolds ??= await (async () => {
    const probe = await mkdtemp(path.join(scratch, "unicode-probe-"));
    try {
      await writeFile(path.join(probe, "\u00e9"), "");
      try { await writeFile(path.join(probe, "e\u0301"), "", { flag: "wx" }); } catch (error) {
        if (error.code === "EEXIST") return true;
        throw error;
      }
      return (await readdir(probe)).length < 2;
    } finally { await rm(probe, { recursive: true, force: true }); }
  })();
  const UNICODE_FOLDS = "this volume keeps one name for two Unicode forms";
  const withTwins = { OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed,Écrits",
    OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed,Écrits" };
  if (wanted("allowed-unresolved")) await check("an allowed directory that cannot be resolved to one directory refuses startup", async () => {
    if (await foldsUnicode()) return skip("an allowed directory in two Unicode forms: " + UNICODE_FOLDS);
    for (const name of twins) await mkdir(path.join(vault, name));
    try {
      assert.equal((await readdir(vault)).filter(name => twins.includes(name)).length, 2, "both Unicode forms are kept");
      const probe = startup(withTwins);
      assert.notEqual(probe.status, 0, "must not start");
      assert.match(probe.output, /headless_create_allowed_directory_unresolved/u, probe.output.slice(-2000));
    } finally { for (const name of twins) await rm(path.join(vault, name), { recursive: true, force: true }); }
  });

  if (wanted("allowed-unresolved")) await check("an allowed directory that becomes ambiguous after startup refuses the creation", async () => {
    if (await foldsUnicode()) return skip("an allowed directory in two Unicode forms: " + UNICODE_FOLDS);
    await freshReceipt();
    const relative = "Allowed/Twins-later.md";
    const instance = await server(withTwins);
    try {
      const id = key("twins");
      const planned = (await plan(instance, relative, id)).body;
      assert.ok(planned.planRef, JSON.stringify(planned));
      for (const name of twins) await mkdir(path.join(vault, name));
      assert.equal((await readdir(vault)).filter(name => twins.includes(name)).length, 2, "both Unicode forms are kept");
      const applied = (await apply(instance, planned, id)).body;
      assert.equal(applied.outcome, "rejected", JSON.stringify(applied));
      assert.equal(applied.refusal?.reasonCode, "headless_create_allowed_directory_unresolved");
      assert.equal(await bytes(relative), undefined);
    } finally {
      await instance.close();
      for (const name of twins) await rm(path.join(vault, name), { recursive: true, force: true });
    }
    assert.deepEqual(await residue(), []);
  });

  /** Replace the private directory with a junction (Windows) or a symbolic link to `target`. */
  const swapStaging = async target => {
    const [binding] = await readdir(staging);
    const directory = path.join(staging, binding);
    await mkdir(target, { recursive: true });
    await rename(directory, directory + ".moved");
    await symlink(target, directory, windows ? "junction" : "dir");
    return async () => { await unlink(directory); await rename(directory + ".moved", directory); };
  };

  if (wanted("staging-junction")) await check("a private directory replaced by a junction or link into an allowed directory before the intent: refused, nothing made there", async () => {
    const target = path.join(vault, "Allowed", "Junction-intent");
    let restore;
    try {
      const { applied, settled } = await paused("before_intent", "Allowed/Junction-intent.md", async () => { restore = await swapStaging(target); });
      assert.equal(applied.outcome, "rejected", JSON.stringify(applied));
      assert.equal(applied.refusal?.reasonCode, "headless_create_staging_invalid");
      assert.equal(settled.outcome, "rejected");
      assert.deepEqual(await readdir(target), [], "nothing was made in the allowed directory");
      assert.equal(await bytes("Allowed/Junction-intent.md"), undefined);
    } finally { await restore?.(); await rm(target, { recursive: true, force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("staging-junction")) await check("a private directory replaced by a junction or link into an allowed directory before the link: never linked, never committed", async () => {
    const target = path.join(vault, "Allowed", "Junction-link");
    const relative = "Allowed/Junction-link.md";
    let restore;
    try {
      const { planned, applied } = await paused("before_exchange", relative, async () => { restore = await swapStaging(target); });
      assert.notEqual(applied.outcome, "committed", JSON.stringify(applied));
      assert.deepEqual(await readdir(target), [], "nothing was made in the allowed directory");
      await restore();
      restore = undefined;
      const { first: settled } = await settleWithFreshServer(planned);
      assert.equal(settled.outcome, "rejected", JSON.stringify(settled));
      assert.equal(settled.refusal?.reasonCode, "headless_create_staging_invalid");
      assert.equal(await bytes(relative), undefined, "nothing was linked");
    } finally { await restore?.(); await rm(target, { recursive: true, force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("staging-junction")) await check("a private directory moved into the vault right after the private write: never answered as not published", async () => {
    const moved = path.join(vault, "Allowed", "Written-moved");
    let stageName, held = false;
    try {
      const { applied, settled } = await paused("stage_written", "Allowed/Written-moved.md", async () => {
        const [binding] = await readdir(staging);
        // Windows refuses to move a directory while the worker holds a file open in it.
        try { await rename(path.join(staging, binding), moved); } catch (error) {
          if (!windows || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
          held = true;
          return;
        }
        [stageName] = await readdir(moved);
      });
      if (held) {
        skip("a private directory moved right after the private write: Windows keeps it in place while the file is open");
        assert.equal(applied.outcome, "committed", JSON.stringify(applied));
        return;
      }
      await assertInVault(applied, path.join(moved, stageName));
      assert.equal(settled.outcome, "failed");
      assert.equal(await bytes("Allowed/Written-moved.md"), undefined, "nothing was linked");
    } finally { await rm(moved, { recursive: true, force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("staging-junction")) await check("a private directory moved into the vault before the cleanup: never committed", async () => {
    const moved = path.join(vault, "Allowed", "Clear-moved");
    const relative = "Allowed/Clear-moved.md";
    let stageName;
    try {
      const { applied, settled } = await paused("publish_before_clear", relative, async () => {
        const [binding] = await readdir(staging);
        await rename(path.join(staging, binding), moved);
        await mkdir(path.join(staging, binding));
        [stageName] = await readdir(moved);
      });
      await assertInVault(applied, path.join(moved, stageName));
      assert.equal(settled.outcome, "failed");
      assert.equal((await stat(path.join(vault, relative))).nlink, 2, "the private file still exists in the vault");
    } finally { await rm(moved, { recursive: true, force: true }); }
    assert.deepEqual(await residue(), []);
  });

  if (wanted("after-link")) {
    const UNACCOUNTED = "publication_other_name_unaccounted";
    const cases = [
      ["in-place rewrite, same size, time restored", async target => {
        const before = await stat(target);
        const handle = await open(target, "r+");
        try { const old = await handle.readFile(); await handle.write(Buffer.from(old.toString().replace("Interrupted", "Rewritten!!")), 0, undefined, 0); }
        finally { await handle.close(); }
        await utimes(target, before.atime, before.mtime);
      }, "failed", "publication_modified_before_verification", { note: "kept" }],
      ["in-place rewrite, longer", async target => { const h = await open(target, "a"); try { await h.write("more\n"); } finally { await h.close(); } },
        "failed", "publication_modified_before_verification", { note: "kept" }],
      ["private file vanished", async (target, stage) => { await unlink(stage); },
        "failed", "publication_private_file_missing", { note: "kept" }],
      ["note moved alone", async target => { await rename(target, path.join(vault, "Outside", path.basename(target))); },
        "failed", "publication_moved_after_create", { note: "moved" }],
      ["directory replaced", async target => {
        const dir = path.dirname(target);
        await rename(dir, dir + "-old");
        await mkdir(dir);
        for (const name of await readdir(dir + "-old")) await rename(path.join(dir + "-old", name), path.join(dir, name));
      }, "failed", "publication_directory_moved", { note: "kept" }],
      // "Published, then moved" with its directory needs the same accounting
      // as a moved note: a third name outside the vault leaves it unconfirmed.
      ["directory replaced, plus a third name outside the vault (nlink 3)", async target => {
        const dir = path.dirname(target);
        await rename(dir, dir + "-old");
        await mkdir(dir);
        for (const name of await readdir(dir + "-old")) await rename(path.join(dir + "-old", name), path.join(dir, name));
        await link(target, path.join(scratch, "third-outside-dir.md"));
      }, "failed", UNACCOUNTED, { note: "kept", noProof: true }],
      // A third name in the vault cannot be told apart from one made before the
      // link: it is reported as the private file in the vault, never committed.
      ["third name in the vault under another name (nlink 3)", async target => { await link(target, path.join(vault, "Backup", path.basename(target))); },
        "failed", "publication_private_file_in_vault", { note: "kept", backup: true }],
      // `committed` needs the kernel to count exactly one name of the note's
      // file. A name the server cannot account for (outside the vault, as C12 in
      // the confinement laboratory, through a directory symbolic link, or in a
      // directory the vault walk missed) is never committed.
      ["third name outside the vault (nlink 3)", async target => { await link(target, path.join(scratch, "third-outside.md")); },
        "failed", UNACCOUNTED, { note: "kept", outside: true, noProof: true }],
      ["third name through a directory symbolic link in the vault (nlink 3)", async target => {
        await mkdir(path.join(scratch, "linked-dir"), { recursive: true });
        await symlink(path.join(scratch, "linked-dir"), path.join(vault, "Allowed", "Linked-dir"), "dir");
        await link(target, path.join(vault, "Allowed", "Linked-dir", "third.md"));
      }, "failed", UNACCOUNTED, { note: "kept", noProof: true, symlinked: true }],
      ["third name in a vault directory the walk misses (nlink 3)", async target => {
        const hidden = path.join(vault, "Allowed", "Hidden-walk");
        await mkdir(hidden, { recursive: true });
        await link(target, path.join(hidden, "third.md"));
        await writeFile(path.join(faults, "readdir-hide"), hidden);
      }, "failed", UNACCOUNTED, { note: "kept", noProof: true }],
      // Moved, but to two vault names: the kernel count is not accounted for by one move.
      ["note moved to two other vault names (nlink 3)", async target => {
        await link(target, path.join(vault, "Outside", "Two-a.md"));
        await link(target, path.join(vault, "Outside", "Two-b.md"));
        await unlink(target);
      }, "failed", UNACCOUNTED, { note: "gone", twoNames: true }],
      ["sibling with another Unicode form", async target => {
        await writeFile(path.join(path.dirname(target), path.basename(target).normalize("NFD")), "twin\n");
      }, "failed", "publication_name_collision", { note: "kept", twin: true }],
      ["note removed", async target => { await unlink(target); }, "failed", "publication_removed_or_replaced", { note: "gone" }],
      ["note replaced", async target => { await unlink(target); await writeFile(target, "Interrupted note.\n"); },
        "failed", "publication_removed_or_replaced", { note: "kept" }],
    ];
    let index = 0;
    for (const [label, mutate, outcome, reason, expect] of cases) {
      const folder = `Allowed/Case${++index}`;
      await mkdir(path.join(vault, folder), { recursive: true });
      const base = label.includes("Unicode") ? "Noté.md" : "Note.md";
      const relative = `${folder}/${base}`;
      await check(`after link, ${label}: ${outcome}`, async () => {
        if (label.includes("Unicode") && await foldsUnicode()) return skip(`after link, ${label}: ${UNICODE_FOLDS}`);
        if (expect.symlinked && windows) return skip(`after link, ${label}: directory symbolic links need a privilege on Windows`);
        const { planned } = await interrupted("after_link", relative);
        const stages = await residue();
        assert.equal(stages.length, 1, "one private file before status");
        const target = path.join(vault, relative);
        assert.equal((await stat(target)).nlink, 2);
        let settled, second;
        try {
          await mutate(target, path.join(staging, stages[0]));
          ({ first: settled, second } = await settleWithFreshServer(planned));
        } finally { await rm(path.join(faults, "readdir-hide"), { force: true }); }
        assert.equal(settled.outcome, outcome, JSON.stringify(settled));
        if (reason) assert.equal(settled.refusal?.reasonCode, reason);
        assert.notEqual(settled.postflight?.status === "verified", outcome !== "committed");
        assert.deepEqual(second, settled);
        assert.deepEqual(await residue(), []);
        if (expect.note === "kept") assert.ok(existsSync(target), "nothing is removed from the vault");
        if (expect.note === "moved") assert.ok(existsSync(path.join(vault, "Outside", base)));
        if (expect.backup) {
          assert.equal((await stat(path.join(vault, "Backup", base))).nlink, 2);
          assert.equal(settled.effectProof?.details?.path, "Backup/" + base, JSON.stringify(settled.effectProof));
        }
        if (expect.outside) assert.equal((await stat(path.join(scratch, "third-outside.md"))).nlink, 2);
        // No vault name found by identity: no proof, and nothing to remove by hand.
        if (expect.noProof) assert.equal(settled.effectProof, null, JSON.stringify(settled.effectProof));
        if (expect.twoNames) assert.ok(["Outside/Two-a.md", "Outside/Two-b.md"].includes(settled.effectProof?.details?.path),
          "the answer names a vault name found by identity: " + JSON.stringify(settled.effectProof));
        if (expect.twin) assert.equal((await readdir(path.join(vault, folder))).length, 2);
      });
    }
    await check("after verdict, in-place rewrite before cleanup: failed", async () => {
      await mkdir(path.join(vault, "Allowed/Late"), { recursive: true });
      const { planned } = await interrupted("after_verdict", "Allowed/Late/Note.md");
      const target = path.join(vault, "Allowed/Late/Note.md");
      await delay(20);
      const h = await open(target, "a");
      try { await h.write("late\n"); } finally { await h.close(); }
      const { first: settled } = await settleWithFreshServer(planned);
      assert.equal(settled.outcome, "failed", JSON.stringify(settled));
      assert.equal(settled.refusal?.reasonCode, "publication_modified_before_verification");
      assert.deepEqual(await residue(), []);
    });
    await check("after verdict, note moved before cleanup: failed", async () => {
      await mkdir(path.join(vault, "Allowed/Gone"), { recursive: true });
      const { planned } = await interrupted("after_verdict", "Allowed/Gone/Note.md");
      await rename(path.join(vault, "Allowed/Gone/Note.md"), path.join(vault, "Outside/Gone.md"));
      const { first: settled } = await settleWithFreshServer(planned);
      assert.equal(settled.outcome, "failed", JSON.stringify(settled));
      assert.equal(settled.refusal?.reasonCode, "publication_moved_after_create");
      assert.equal((await stat(path.join(vault, "Outside/Gone.md"))).nlink, 1);
    });
  }

  if (linuxMount && wanted("linux-mount")) await check("linux-mount: creation through a first-level mount point", async () => {
    assert.equal(process.platform, "linux");
    const source = path.join(scratch, "source", "Agents");
    await mkdir(source, { recursive: true });
    await mkdir(path.join(vault, "Agents"), { recursive: true });
    const mounted = spawnSync("mount", ["--bind", source, path.join(vault, "Agents")], { encoding: "utf8" });
    assert.equal(mounted.status, 0, "run under unshare -r -m: " + mounted.stderr);
    auditRoots.push(path.join(scratch, "source"));
    const settings = { OBSIDIAN_HEADLESS_CREATE_PROTECTION: "linux-mount", OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Agents,Allowed",
      OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Agents" };
    const instance = await server(settings);
    try {
      const id = key("mount");
      const planned = (await plan(instance, "Agents/Mounted.md", id)).body;
      const applied = (await apply(instance, planned, id)).body;
      assert.equal(applied.outcome, "committed", JSON.stringify(applied));
      assert.equal((await stat(path.join(vault, "Agents/Mounted.md"))).nlink, 1);
      assert.ok(existsSync(path.join(source, "Mounted.md")));
      await assert.rejects(rename(path.join(vault, "Agents/Mounted.md"), path.join(vault, "Outside/Mounted.md")), { code: "EXDEV" });
      await assert.rejects(rename(path.join(vault, "Agents"), path.join(vault, "Outside/Agents")), { code: "EBUSY" });
    } finally { await instance.close(); }
    const nested = startup({ ...settings, OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed/Sub" });
    assert.match(nested.output, /headless_create_protection_missing/u);
    const unmounted = startup({ ...settings, OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed" });
    assert.match(unmounted.output, /headless_create_protection_missing/u);
    const other = argument("other-volume");
    if (other) assert.match(startup({ ...settings, OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: other }).output, /headless_create_staging_other_volume/u);
    // A staging directory in the mount source, directly or through a second
    // bind of it, is inside the vault: refused before anything is made there.
    const mirror = path.join(scratch, "mirror");
    await mkdir(mirror, { recursive: true });
    assert.equal(spawnSync("mount", ["--bind", source, mirror]).status, 0);
    try {
      for (const inSource of [path.join(source, ".staging"), path.join(mirror, ".staging")]) {
        const refused = startup({ ...settings, OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: inSource });
        assert.notEqual(refused.status, 0, inSource + " must not start");
        assert.match(refused.output, /headless_create_staging_invalid/u, refused.output.slice(-2000));
        assert.equal(existsSync(path.join(source, ".staging")), false, "nothing was made in the mount source");
      }
    } finally { spawnSync("umount", [mirror]); }
    // The mount source bound a second time inside the vault: the note would
    // be visible outside the allowed directory. Refused at startup.
    const second = path.join(vault, "Outside", "Mirror");
    await mkdir(second, { recursive: true });
    assert.equal(spawnSync("mount", ["--bind", source, second]).status, 0);
    try {
      const refused = startup(settings);
      assert.notEqual(refused.status, 0, "a second view of the source must not start");
      assert.match(refused.output, /headless_create_source_mounted_twice/u, refused.output.slice(-2000));
    }
    finally { spawnSync("umount", [second]); }
    // Stacked mounts: a mount on a mount point hides the mount it covers and
    // every mount below it, which stay listed in /proc/self/mountinfo.
    const mount = (...args) => assert.equal(spawnSync("mount", args, { encoding: "utf8" }).status, 0, args.join(" "));
    const parentView = path.join(vault, "Outside", "Work");
    await mkdir(parentView, { recursive: true });
    mount("--bind", path.dirname(source), parentView);
    try {
      // The source's parent at Outside/Work, its Agents part covered by a tmpfs: no visible second view.
      mount("-t", "tmpfs", "tmpfs", path.join(parentView, "Agents"));
      const covered = startup(settings);
      assert.doesNotMatch(covered.output, /headless_create_source_mounted_twice/u, "a covered view is not a second view");
      assert.equal(covered.status, 0, covered.output.slice(-2000));
      // The source's parent bound again on Outside/Work hides the tmpfs: Agents shows the source there again.
      mount("--bind", path.dirname(source), parentView);
      const stacked = startup(settings);
      assert.notEqual(stacked.status, 0, "a second view stacked over a covered one must not start");
      assert.match(stacked.output, /headless_create_source_mounted_twice/u, stacked.output.slice(-2000));
    } finally {
      for (const point of [parentView, path.join(parentView, "Agents"), parentView]) spawnSync("umount", [point]);
      spawnSync("umount", ["-l", parentView]);
    }
    // A second view hidden by a mount made afterwards on one of its parents is not visible.
    const hiddenView = path.join(vault, "Outside", "Hidden", "Mirror");
    await mkdir(hiddenView, { recursive: true });
    mount("--bind", source, hiddenView);
    try {
      mount("-t", "tmpfs", "tmpfs", path.dirname(hiddenView));
      const hidden = startup(settings);
      assert.doesNotMatch(hidden.output, /headless_create_source_mounted_twice/u, "a hidden view is not a second view");
      assert.equal(hidden.status, 0, hidden.output.slice(-2000));
    } finally { spawnSync("umount", [path.dirname(hiddenView)]); spawnSync("umount", [hiddenView]); }
  });

  if (linuxMount && wanted("linux-mount")) await check("linux-mount: a staging directory replaced by a link to the mount source never leaves its private file there", async () => {
    const source = path.join(scratch, "source", "Agents");
    const settings = { OBSIDIAN_HEADLESS_CREATE_PROTECTION: "linux-mount", OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Agents,Allowed",
      OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Agents" };
    const relative = "Agents/Staging-link.md";
    const marker = path.join(scratch, `pause-${++sequence}.marker`);
    const id = key("staging-link");
    await freshReceipt();
    const planner = await server(settings);
    let planned;
    try { planned = (await plan(planner, relative, id)).body; } finally { await planner.close(); }
    assert.ok(planned.planRef, JSON.stringify(planned));
    const [binding] = await readdir(staging);
    const directory = path.join(staging, binding);
    // After the first admission, the private directory becomes a link to the
    // mount source; the worker stops before the link; the directory is put back.
    const crashing = await server({ ...settings, OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE: "before_intent:" + marker,
      OPTIMIKE_TEST_HEADLESS_CREATE_CRASH: "before_link" });
    try {
      const applying = apply(crashing, planned, id).then(result => result.body, error => ({ crashed: String(error) }));
      for (let wait = 0; !existsSync(marker); wait++) { assert.ok(wait < 1_500, "the creation reached before_intent"); await delay(20); }
      await rename(directory, directory + ".moved");
      await symlink(source, directory);
      await unlink(marker);
      await applying;
    } finally {
      await rm(marker, { force: true });
      await crashing.close();
      await unlink(directory).catch(() => {});
      await rename(directory + ".moved", directory).catch(() => {});
    }
    await delay(1_200);
    const settler = await server(settings);
    let settled;
    try { settled = (await status(settler, planned)).body; } finally { await settler.close(); }
    assert.deepEqual((await readdir(source)).filter(name => name.startsWith("create-")), [], "no private file in the mount source");
    assert.equal(settled.outcome, "rejected", JSON.stringify(settled));
    assert.equal(settled.refusal?.reasonCode, "headless_create_staging_invalid");
    assert.equal(await bytes(relative), undefined);
  });

  if (linuxMount && wanted("linux-mount")) await check("linux-mount: a staging directory visible inside the vault through another mount: refused at startup and before each creation", async () => {
    const work = path.join(scratch, "source");
    // A staging directory beside the mount source, on the same volume. The
    // audit watches only the source itself meanwhile: the staging directory
    // beside it is not a vault path.
    const beside = path.join(work, ".staging");
    await mkdir(beside, { recursive: true });
    const audited = auditRoots.indexOf(work);
    assert.ok(audited >= 0, "the first linux-mount check ran");
    auditRoots[audited] = path.join(work, "Agents");
    try {
      const settings = { OBSIDIAN_HEADLESS_CREATE_PROTECTION: "linux-mount", OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Agents,Allowed",
        OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Agents", OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: beside };
      const healthy = startup(settings);
      assert.equal(healthy.status, 0, "without another mount, it starts\n" + healthy.output.slice(-2000));
      const mount = (...args) => assert.equal(spawnSync("mount", args, { encoding: "utf8" }).status, 0, args.join(" "));
      const privateFiles = async directory => {
        const found = [];
        for (const item of await readdir(directory, { withFileTypes: true, recursive: true }).catch(() => [])) {
          if (item.name.startsWith("create-")) found.push(path.join(item.parentPath ?? item.path, item.name));
        }
        return found;
      };
      const views = [
        ["the staging directory bound inside the vault", () => {
          const point = path.join(vault, "Outside", "StagingView");
          return { point, view: point, make: () => mount("--bind", beside, point), points: [point] };
        }],
        // The covered view: the source's parent inside the vault, the source itself under a tmpfs.
        ["the staging volume bound inside the vault, its agent directory covered", () => {
          const point = path.join(vault, "Outside", "SourceView");
          return { point, view: path.join(point, ".staging"),
            make: () => { mount("--bind", work, point); mount("-t", "tmpfs", "tmpfs", path.join(point, "Agents")); },
            points: [path.join(point, "Agents"), point] };
        }],
      ];
      for (const [label, describe] of views) {
        const { point, view, make, points } = describe();
        await mkdir(point, { recursive: true });
        await freshReceipt();
        // A server started before the mount: its creation is refused before any write.
        const instance = await server(settings);
        try {
          const id = key("staging-view");
          const relative = `Agents/Staging-view-${points.length}.md`;
          const planned = (await plan(instance, relative, id)).body;
          assert.ok(planned.planRef, JSON.stringify(planned));
          make();
          const refused = startup(settings);
          assert.notEqual(refused.status, 0, label + ": must not start");
          assert.match(refused.output, /headless_create_staging_invalid/u, label + "\n" + refused.output.slice(-2000));
          const applied = (await apply(instance, planned, id)).body;
          assert.equal(applied.outcome, "rejected", label + " " + JSON.stringify(applied));
          assert.equal(applied.refusal?.reasonCode, "headless_create_staging_invalid", label);
          assert.equal(await bytes(relative), undefined, label);
          assert.deepEqual(await privateFiles(view), [], label + ": no private file was ever written in the vault");
        } finally {
          await instance.close();
          for (const target of points) spawnSync("umount", [target]);
        }
      }
      assert.deepEqual(await privateFiles(beside), []);
    } finally { auditRoots[audited] = work; }
  });

  await check("system-call audit: the only vault mutation is link(private file, new note)", async () => {
    const records = readFileSync(auditLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    const fold = value => windows ? value.toLowerCase() : value;
    const inStaging = value => [staging, path.join(scratch, "staging-b")].some(dir => fold(path.resolve(value)).startsWith(fold(path.resolve(dir)) + path.sep));
    const links = records.filter(item => item.op === "link" && item.worker && inStaging(item.args[0]));
    const others = records.filter(item => !links.includes(item));
    assert.deepEqual(others, [], "forbidden calls on vault paths");
    if (!only) assert.ok(links.length > 0, "the audit saw the links");
    console.log(`AUDIT ${records.length} vault mutations recorded, all ${links.length} are link(staging -> new note)`);
  });
} finally {
  const failed = outcomes.filter(item => !item.ok);
  const skipped = outcomes.filter(item => item.ok && item.skipped);
  const passed = outcomes.length - failed.length - skipped.length;
  console.log(`\n${passed} passed, ${skipped.length} skipped, ${failed.length} failed of ${outcomes.length} on ${process.platform}`
    + (skipped.length ? "; skipped: " + skipped.map(item => item.name).join(" | ") : "")
    + (partlySkipped.length ? "; partly skipped: " + partlySkipped.join(" | ") : "")
    + (failed.length ? "; failed: " + failed.map(item => item.name).join(" | ") : ""));
  if (process.env.MCP_TEST_KEEP_STATE !== "1") await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  else console.log("kept " + scratch);
}
