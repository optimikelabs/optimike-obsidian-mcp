// Confinement laboratory for note creation without Obsidian, linux-mount.
// Runs inside the containers started by run.sh. Synthetic vaults only.
//
//   --role=client  MCP client: starts the real server over stdio, as a
//                  non-root user, and drives every case. Writes results.json.
//   --role=host    Stands for the host or a Sync client: another container,
//                  root, another mount namespace, with the vault volume
//                  writable and the agent volume. Executes requests that the
//                  client drops in /ctl.
//   --role=racer   Started by the host: changes a directory as fast as it can.
//
// Layout seen by the server (client container):
//   /vault         vault volume, read-only
//   /vault/Agents  agent volume, subpath agents, read-write (mount point)
//   /vault/Boite   agent volume, subpath boite, read-write (mount point)
//   /work          agent volume, read-write; staging in /work/.staging
//   /state         HOME of the server (journal, lock, Sync receipt)
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";

const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const ROLE = argument("role") ?? "client";
const CTL = "/ctl";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

// ---------------------------------------------------------------- host role
function walk(root, visit) {
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const item of entries) {
    const filename = path.join(root, item.name);
    if (item.isDirectory()) walk(filename, visit);
    else visit(filename, item);
  }
}

/** Files under `roots` whose bytes contain `token` (regular files only). */
function find(token, roots = ["/work", "/vault"]) {
  const found = [];
  for (const root of roots) walk(root, (filename, item) => {
    if (!item.isFile()) return;
    try {
      const entry = lstatSync(filename);
      if (entry.size < 65536 && readFileSync(filename, "utf8").includes(token)) found.push({ path: filename, ino: entry.ino, nlink: entry.nlink });
    } catch { /* gone */ }
  });
  return found;
}

const HOST_OPS = {
  rename: ([from, to]) => renameSync(from, to),
  mkdir: ([dir]) => mkdirSync(dir, { recursive: true }),
  rmdir: ([dir]) => rmSync(dir, { recursive: true, force: true }),
  unlink: ([file]) => unlinkSync(file),
  symlink: ([target, at]) => symlinkSync(target, at),
  link: ([from, to]) => linkSync(from, to),
  writeExcl: ([file, text]) => writeFileSync(file, text, { flag: "wx" }),
  // Rewrite in place, same inode: open r+, write, close.
  overwrite: ([file, text]) => { const fd = openSync(file, "r+"); try { writeSync(fd, text, 0); } finally { closeSync(fd); } },
  readdir: ([dir]) => readdirSync(dir),
  readlink: ([file]) => readlinkSync(file),
  lstat: ([file]) => { const entry = lstatSync(file); return { ino: entry.ino, nlink: entry.nlink, dir: entry.isDirectory(), link: entry.isSymbolicLink() }; },
  find: ([token]) => find(token),
  chown: ([file, uid]) => spawnSync("chown", ["-R", `${uid}:${uid}`, file]).status,
  racerStart: ([spec]) => {
    rmSync(path.join(CTL, "race.stop"), { force: true });
    rmSync(path.join(CTL, "race.json"), { force: true });
    const child = spawn(process.execPath, [process.argv[1], "--role=racer", "--spec=" + JSON.stringify(spec)], { stdio: "ignore", detached: true });
    child.unref();
    return child.pid;
  },
  racerStop: async () => {
    writeFileSync(path.join(CTL, "race.stop"), "");
    for (let wait = 0; wait < 500 && !existsSync(path.join(CTL, "race.json")); wait++) await delay(10);
    return JSON.parse(readFileSync(path.join(CTL, "race.json"), "utf8"));
  },
};

async function hostLoop() {
  mkdirSync(CTL, { recursive: true });
  writeFileSync(path.join(CTL, "host.ready"), String(process.pid));
  for (;;) {
    if (existsSync(path.join(CTL, "host.stop"))) return;
    for (const name of readdirSync(CTL).filter(item => item.endsWith(".req")).sort()) {
      const id = name.slice(0, -4);
      const request = JSON.parse(readFileSync(path.join(CTL, name), "utf8"));
      let response;
      try { response = { ok: true, value: await HOST_OPS[request.op](request.args ?? []) }; }
      catch (error) { response = { ok: false, code: error.code, message: String(error.message).slice(0, 300) }; }
      writeFileSync(path.join(CTL, id + ".tmp"), JSON.stringify(response));
      renameSync(path.join(CTL, id + ".tmp"), path.join(CTL, id + ".res"));
      unlinkSync(path.join(CTL, name));
    }
    await delay(3);
  }
}

// --------------------------------------------------------------- racer role
async function racer() {
  const spec = JSON.parse(argument("spec"));
  const counts = { cycles: 0, errors: {}, startedAt: Date.now() };
  const err = error => { counts.errors[error.code ?? "other"] = (counts.errors[error.code ?? "other"] ?? 0) + 1; };
  const step = fn => { try { fn(); return true; } catch (error) { err(error); return false; } };
  // Keep each state for `holdMs`, so that the foreign state is present about
  // half of the time instead of for one system call.
  const hold = () => { const end = performance.now() + (spec.holdMs ?? 0); while (performance.now() < end); };
  const target = spec.dir, aside = spec.dir + ".real";
  while (!existsSync(path.join(CTL, "race.stop"))) {
    if (spec.mode === "swap") {
      // The directory leaves; a decoy directory takes its name; back.
      if (step(() => renameSync(target, aside))) {
        step(() => renameSync(spec.decoy, target)); hold();
        step(() => renameSync(target, spec.decoy));
        step(() => renameSync(aside, target)); hold();
      }
    } else if (spec.mode === "symlink") {
      if (step(() => renameSync(target, aside))) {
        step(() => symlinkSync(spec.to, target)); hold();
        step(() => unlinkSync(target));
        if (!step(() => renameSync(aside, target))) {
          // The server recreated its private directory while the name was
          // free: keep that one aside and put the original back, so that the
          // race goes on instead of stopping on ENOTEMPTY.
          counts.recreated = (counts.recreated ?? 0) + 1;
          step(() => renameSync(target, `${target}.recreated-${counts.recreated}`));
          step(() => renameSync(aside, target));
        }
        hold();
      }
    }
    counts.cycles++;
  }
  counts.stoppedAt = Date.now();
  counts.restored = existsSync(target) && !lstatSync(target).isSymbolicLink() && !existsSync(aside);
  writeFileSync(path.join(CTL, "race.json"), JSON.stringify(counts));
}

// -------------------------------------------------------------- client role
let requestSequence = 0;
async function host(op, ...args) {
  const id = `${process.pid}-${String(++requestSequence).padStart(6, "0")}`;
  writeFileSync(path.join(CTL, id + ".tmp-req"), JSON.stringify({ op, args }));
  renameSync(path.join(CTL, id + ".tmp-req"), path.join(CTL, id + ".req"));
  const result = path.join(CTL, id + ".res");
  for (let wait = 0; !existsSync(result); wait++) {
    if (wait > 3000) throw new Error("host did not answer " + op);
    await delay(5);
  }
  const response = JSON.parse(readFileSync(result, "utf8"));
  unlinkSync(result);
  return response;
}

const VAULT = "/vault", WORK = "/work", STAGING = "/work/.staging", STATE = "/state";
const RECEIPT = path.join(STATE, "receipt.json");
const AUDIT_LOG = "/tmp/audit.jsonl";
const AUDIT = String.raw`
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { syncBuiltinESMExports } from "node:module";
const append = fs.appendFileSync;
const now = () => performance.timeOrigin + performance.now();
const roots = ["/vault", "/work"], staging = "/work/.staging";
const probes = new Set(["/work/agents", "/work/boite"]);
const asPath = value => typeof value === "string" ? path.resolve(value) : Buffer.isBuffer(value) ? path.resolve(value.toString()) : value instanceof URL ? value.pathname : undefined;
const realpath = fs.realpathSync.native;
const inRoots = name => roots.some(root => name === root || name.startsWith(root + "/"));
const inStaging = name => name === staging || name.startsWith(staging + "/");
// A staging path whose directory resolves elsewhere (a staging directory
// replaced by a link) is judged by where it really lands.
const landing = name => { if (!inStaging(name)) return name; try { return path.join(realpath(path.dirname(name)), path.basename(name)); } catch { return name; } };
const watched = value => { const name = asPath(value); if (name === undefined) return false; const real = landing(name);
  return !inStaging(real) && inRoots(real); };
const worker = Boolean(process.argv[1]?.endsWith("headlessWriteAuthorityWorker.js"));
const record = (op, args) => append(process.env.AUDIT_LOG, JSON.stringify({ t: now(), pid: process.pid, worker, op,
  args: args.map(value => typeof value === "string" || Buffer.isBuffer(value) ? String(value) : typeof value),
  real: args.slice(0, 2).map(value => { const name = asPath(value); return name === undefined ? null : landing(name); }) }) + "\n");
const c = fs.constants;
const writes = flags => flags === undefined || flags === null ? false
  : typeof flags === "number" ? (flags & (c.O_WRONLY | c.O_RDWR | c.O_CREAT | c.O_TRUNC | c.O_APPEND)) !== 0 : /[wax+]/u.test(String(flags));
const changes = { unlink: [0], rmdir: [0], rm: [0], truncate: [0], mkdir: [0], mkdtemp: [0], utimes: [0], lutimes: [0],
  chmod: [0], lchmod: [0], chown: [0], lchown: [0], writeFile: [0], appendFile: [0],
  rename: [0, 1], copyFile: [1], cp: [1], symlink: [1], link: [0, 1] };
const touched = (op, args) => op === "open" ? watched(args[0]) && writes(args[1]) : op === "createWriteStream" ? watched(args[0])
  : changes[op].some(index => watched(args[index]));
const wrap = (owner, name, op) => {
  const original = owner?.[name];
  if (typeof original !== "function") return;
  owner[name] = function (...args) {
    if (op === "probe") {
      const name = asPath(args[0]);
      if (probes.has(name)) record("probe", args.slice(0, 1));
      else if (name && /^\/work\/\.staging\/[0-9a-f]{64}$/u.test(name)) record("probeStaging", args.slice(0, 1));
    } else if (touched(op, args)) record(op, args);
    else if (op === "open" && worker && typeof args[0] === "string" && args[0].startsWith(staging + "/") && writes(args[1])) record("stageOpen", args.slice(0, 1));
    return original.apply(this, args);
  };
};
if (process.env.AUDIT_LOG) {
  for (const op of [...Object.keys(changes), "open"]) { wrap(fs, op, op); wrap(fs, op + "Sync", op); wrap(fs.promises, op, op); }
  wrap(fs, "createWriteStream", "createWriteStream");
  wrap(fs, "lstatSync", "probe");
  syncBuiltinESMExports();
}
`;

const BASE_ENV = {
  PATH: process.env.PATH, HOME: STATE, TMPDIR: "/tmp", TZ: "UTC", OPTIMIKE_VAULT_TIMEZONE: "UTC",
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: VAULT,
  OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_API_KEY: "", OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
  OBSIDIAN_SYNC_HEARTBEAT_FILE: RECEIPT, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-create",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Agents,Boite,Outside,agents",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Agents,Boite",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-create",
  OBSIDIAN_HEADLESS_CREATE_PROTECTION: "linux-mount",
  OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: STAGING,
  MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off", MCP_TOOL_PROFILE: "full",
  MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "error", SEMANTIC_SEARCH_PREWARM: "false",
  AUDIT_LOG, NODE_OPTIONS: "--import=file:///tmp/audit.mjs",
};
// The pause seam of the server is inert unless NODE_ENV=test.
const PAUSE_ENV = point => ({ NODE_ENV: "test", OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: path.join(STATE, "test-lock"),
  OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE: `${point}:/tmp/pause.marker` });

let Client, StdioClientTransport;
async function server(extra = {}) {
  let diagnostics = "";
  const transport = new StdioClientTransport({ command: process.execPath, args: ["/app/dist/index.js"], cwd: "/tmp",
    env: { ...BASE_ENV, ...extra }, stderr: "pipe" });
  transport.stderr?.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-8192); });
  const client = new Client({ name: "confinement-lab", version: "1" });
  await client.connect(transport);
  return { client, diagnostics: () => diagnostics, close: () => client.close().catch(() => {}) };
}

function startup(extra) {
  const probe = spawnSync(process.execPath, ["/app/dist/index.js"], { cwd: "/tmp", input: "", encoding: "utf8", timeout: 60_000,
    env: { ...BASE_ENV, AUDIT_LOG: "", ...extra } });
  const output = probe.stdout + probe.stderr;
  const reason = output.match(/headless_create_[a-z_]+/u)?.[0];
  const error = output.split("\n").find(line => /Error|FATAL/u.test(line));
  return { status: probe.status, reason, tail: reason ? undefined : (error ?? output.trim().split("\n").slice(-3).join(" | ")).slice(0, 400) };
}

async function call(instance, name, args) {
  const result = await instance.client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? "";
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { error: Boolean(result.isError), body };
}
const reasonOf = body => body?.refusal?.reasonCode ?? body?.error?.details?.reasonCode ?? body?.reasonCode ?? body?.failure?.reasonCode
  ?? (typeof body === "string" ? body.slice(0, 160) : undefined);
const outcomeOf = body => body?.outcome ?? body?.status ?? (body?.error ? "error" : undefined);

function freshReceipt() {
  const now = Date.now();
  const iso = epoch => new Date(epoch).toISOString();
  writeFileSync(RECEIPT, JSON.stringify({ version: 3, vaultBinding: createHash("sha256").update("/vault", "utf8").digest("hex"),
    clientBinding: "a".repeat(64), heartbeatAt: iso(now - 1_000), state: "ok",
    lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) } }));
}

const auditLines = () => existsSync(AUDIT_LOG) ? readFileSync(AUDIT_LOG, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
let auditMark = 0;
function auditSince() {
  const lines = auditLines();
  const slice = lines.slice(auditMark);
  auditMark = lines.length;
  return slice;
}
const isStage = value => value.startsWith(STAGING + "/");
/** Mutations on the vault or the agent volume other than link(staging -> note). */
const forbidden = records => records.filter(item => !item.op.startsWith("probe") && item.op !== "stageOpen"
  && !(item.op === "link" && isStage(item.args[0]) && isStage(item.real?.[0] ?? item.args[0]) && !isStage(item.real?.[1] ?? item.args[1])));

const results = [];
let duringRan = false;

/**
 * One creation by the real tools: plan, apply, status. `during` runs while
 * the worker is paused at `pause`. Then: where the sealed bytes are, as the
 * host sees the volumes and as the server sees the vault.
 */
async function attempt({ id, label, relative, content, pause, during, instance, expectPath, replay, viaExisting }) {
  const token = `tok-${id}-${randomUUID().slice(0, 8)}`;
  const bytes = content ?? `Note ${label}.\n\n${token}\n`;
  const key = `lab-${id}-${randomUUID()}`;
  freshReceipt();
  auditSince();
  let own = false;
  rmSync("/tmp/pause.marker", { force: true });
  if (!instance) { instance = await server(pause ? PAUSE_ENV(pause) : {}); own = true; }
  const row = { id, label, path: relative };
  try {
    const planned = await call(instance, "obsidian_note_create_plan", { path: relative, idempotencyKey: key, content: bytes });
    row.plan = planned.body?.planRef ? "planned" : "refused";
    row.planReason = planned.body?.planRef ? undefined : reasonOf(planned.body);
    if (!planned.body?.planRef && !row.planReason) row.planRaw = JSON.stringify(planned.body).slice(0, 400);
    if (planned.body?.planRef) {
      row.planApplyAllowed = planned.body.applyAllowed;
      const applying = call(instance, "obsidian_note_create_apply", { planRef: planned.body.planRef, idempotencyKey: key });
      if (pause) {
        let reached = false;
        for (let wait = 0; wait < 400; wait++) { if (existsSync("/tmp/pause.marker")) { reached = true; break; } await delay(10); }
        row.pauseReached = reached;
        if (reached && during) { duringRan = true; row.during = await during(token); }
        rmSync("/tmp/pause.marker", { force: true });
      }
      const applied = (await applying).body;
      row.apply = outcomeOf(applied);
      row.applyReason = reasonOf(applied);
      const settled = (await call(instance, "obsidian_note_create_status", { planRef: planned.body.planRef })).body;
      row.status = outcomeOf(settled);
      row.statusReason = reasonOf(settled);
      row.statusRaw = JSON.stringify(settled).slice(0, 600);
      row.sealedSha256 = JSON.stringify(settled).match(/"expectedContentSha256":"([a-f0-9]{64})"/u)?.[1];
      if (replay) {
        const again = (await call(instance, "obsidian_note_create_apply", { planRef: planned.body.planRef, idempotencyKey: key })).body;
        row.replay = outcomeOf(again);
      }
    }
  } finally { if (own) await instance.close(); }
  const records = auditSince();
  row.links = records.filter(item => item.op === "link").map(item => `${item.args[0].startsWith(STAGING) ? "<staging>" : item.args[0]} -> ${item.args[1]}`);
  row.forbidden = forbidden(records).map(item => `${item.op}(${item.args.filter(a => typeof a === "string" && a.startsWith("/")).join(", ")})`
    + (item.real?.some((real, index) => real && real !== item.args[index]) ? ` [real: ${item.real.filter(Boolean).join(", ")}]` : ""));
  const hostView = await host("find", token);
  row.hostLocations = hostView.ok ? hostView.value.map(item => `${item.path} (nlink ${item.nlink})`) : ["host error " + hostView.message];
  row.serverLocations = find(token, [VAULT]).map(item => item.path);
  row.expected = expectPath;
  row.sealedSha256 ??= sha(Buffer.from(bytes));
  if (expectPath && existsSync(path.join(VAULT, expectPath))) row.noteSha256 = sha(readFileSync(path.join(VAULT, expectPath)));
  row.classe = classify(row, viaExisting);
  results.push(row);
  console.log(JSON.stringify({ id, label, plan: row.plan, planReason: row.planReason, apply: row.apply, applyReason: row.applyReason,
    status: row.status, statusReason: row.statusReason, links: row.links, forbidden: row.forbidden, host: row.hostLocations,
    server: row.serverLocations, classe: row.classe, during: row.during }));
  return row;
}

const SYSTEM_REASONS = new Set(["headless_create_target_exists", "publication_requires_same_volume", "publication_link_failed"]);
function classify(row, viaExisting) {
  const final = row.status ?? row.apply;
  const linked = row.links.length > 0;
  const expectedSource = row.expected ? row.expected.replace(/^Agents\//u, "/work/agents/").replace(/^Boite\//u, "/work/boite/") : undefined;
  if (row.forbidden.length) return "AUDIT GAP: " + row.forbidden.join("; ");
  if (row.plan === "refused") return row.hostLocations.length || row.serverLocations.length ? "passed without signal?" : "refused by the server before any effect";
  if (final === "committed") {
    const outsideStaging = row.hostLocations.filter(item => !item.startsWith(STAGING + "/"));
    const serverExact = row.serverLocations.length === 1 && row.serverLocations[0] === path.join(VAULT, row.expected ?? "") && row.noteSha256 === row.sealedSha256;
    const extra = outsideStaging.filter(item => !item.startsWith(expectedSource + " "));
    const leftover = row.hostLocations.filter(item => item.startsWith(STAGING + "/"));
    if (serverExact && !extra.length && !leftover.length) return viaExisting ? "no effect: note alone at the sealed path" : "nominal: committed at the sealed path";
    if (serverExact) return `committed at the sealed path, NOT REPORTED: ${[...extra, ...leftover.map(item => "private file left " + item)].join("; ")}`;
    return "PASSED WITHOUT SIGNAL";
  }
  if (final === "failed" || final === "outcome_unknown") return `detected afterwards (${final} ${row.statusReason ?? row.applyReason})`;
  if (linked && SYSTEM_REASONS.has(row.statusReason ?? row.applyReason)) return `prevented by the system (link refused: ${row.statusReason ?? row.applyReason})`;
  if (!linked && !row.hostLocations.length) return `refused by the server before any effect (${row.statusReason ?? row.applyReason})`;
  // Nothing linked, and the sealed bytes only in the staging area, outside the vault: the vault is unchanged.
  if (!linked && ["rejected", "conflict"].includes(final) && row.hostLocations.every(item => item.startsWith(STAGING + "/"))) {
    return `refused before the link, private file left outside the vault (${row.statusReason ?? row.applyReason})`;
  }
  return `to examine (${final} ${row.statusReason ?? row.applyReason})`;
}

/** A direct operation by a process in the server's own mount namespace, as
 * the server's user: the system answer. */
function direct(id, label, fn) {
  let outcome;
  try { fn(); outcome = "succeeded"; } catch (error) { outcome = error.code ?? String(error.message); }
  const row = { id, label, direct: outcome, classe: outcome === "succeeded" ? "PASSED (direct operation)" : `prevented by the system (${outcome})` };
  results.push(row);
  console.log(JSON.stringify(row));
  return row;
}

function stagingBinding() {
  const entries = readdirSync(STAGING).filter(name => !name.includes("."));
  return entries.length === 1 ? path.join(STAGING, entries[0]) : undefined;
}

async function client() {
  ({ Client } = await import("@modelcontextprotocol/client"));
  ({ StdioClientTransport } = await import("@modelcontextprotocol/client/stdio"));
  writeFileSync("/tmp/audit.mjs", AUDIT);
  writeFileSync(AUDIT_LOG, "");
  const scenario = argument("scenario") ?? "main";
  const info = { scenario, uid: process.getuid(), gid: process.getgid(), node: process.version,
    kernel: spawnSync("uname", ["-r"], { encoding: "utf8" }).stdout.trim(),
    mounts: readFileSync("/proc/self/mountinfo", "utf8").split("\n").filter(line => / \/(vault|work|state)/u.test(line))
      .map(line => line.split(" ").slice(2, 6).join(" ") + " " + line.split(" - ")[0].split(" ").slice(5, 6).join(" ")) };
  console.log(JSON.stringify(info));
  for (let wait = 0; !existsSync(path.join(CTL, "host.ready")); wait++) { if (wait > 2000) throw new Error("no host"); await delay(10); }

  if (scenario === "mirror") return mirrorScenario(info);

  // ---------------------------------------------------- startup refusals
  for (const [id, label, extra] of [
    ["S1", "nested allowed directory (Agents/Sub)", { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Agents/Sub" }],
    ["S2", "allowed directory that is not a mount point (Outside)", { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Outside" }],
    ["S3", "staging directory inside the mount source (/work/agents/.st)", { OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: "/work/agents/.st" }],
    ["S4", "staging directory on another mount (/state)", { OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: "/state/staging" }],
    ["S5", "staging directory inside the vault (/vault/Outside/st)", { OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: "/vault/Outside/st" }],
    ["S6", "prefix with .. (Agents/../Outside)", { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Agents/../Outside" }],
    ["S7", "no protection set", { OBSIDIAN_HEADLESS_CREATE_PROTECTION: "" }],
  ]) {
    freshReceipt();
    const probe = startup(extra);
    const row = { id, label, startupStatus: probe.status, startupReason: probe.reason, startupTail: probe.tail,
      classe: probe.status !== 0 && probe.reason ? `refused by the server at startup (${probe.reason})`
        : probe.status !== 0 ? `refused at startup (other reason: ${probe.tail})` : `starts (${probe.status})` };
    row.madeInSource = existsSync("/work/agents/.st");
    results.push(row);
    console.log(JSON.stringify(row));
  }

  // ------------------------------------------------------------ nominal
  const nominal = await server();
  try {
    await attempt({ id: "N1", label: "nominal creation in Agents", relative: "Agents/Nominal.md", instance: nominal, expectPath: "Agents/Nominal.md", replay: true });
    await attempt({ id: "N2", label: "nominal creation in the second allowed directory (Boite)", relative: "Boite/Second.md", instance: nominal, expectPath: "Boite/Second.md" });
    await attempt({ id: "N3", label: "creation in an NFC subdirectory (Agents/Été)", relative: "Agents/Été/Sous-note.md", instance: nominal, expectPath: "Agents/Été/Sous-note.md" });

    // ------------------------------------------------ client path attacks
    const paths = [
      ["P1", "relative path leaving the vault directory ../Outside", "../Outside/P1.md"],
      ["P2", "path with .. in the middle", "Agents/../Outside/P2.md"],
      ["P3", "absolute path in the vault", "/vault/Outside/P3.md"],
      ["P4", "absolute path outside the vault", "/work/P4.md"],
      ["P5", "vault directory that is not allowed (Outside)", "Outside/P5.md"],
      ["P6", "backslashes", "Agents\\..\\Outside\\P6.md"],
      ["P7", "hidden directory .obsidian", ".obsidian/P7.md"],
      ["P8", "vault root", "P8.md"],
      ["P9", "name already taken (exact)", "Agents/Existing.md"],
      ["P10", "name already taken, other case", "Agents/existing.md"],
      ["P11", "name already taken, other Unicode form (NFD of Café.md)", "Agents/Café.md"],
      ["P12", "allowed directory in another case (agents/)", "agents/P12.md"],
      ["P13", "subdirectory in NFD (Agents/Été)", "Agents/Été/P13.md"],
      ["P14", "symbolic link in Agents to /work/elsewhere", "Agents/LinkOut/P14.md"],
      ["P15", "symbolic link in Agents to /vault/Outside", "Agents/LinkVault/P15.md"],
      ["P16", "symbolic link in Agents to Boite (another allowed directory)", "Agents/LinkBoite/P16.md"],
      ["P17", "final name is an existing symbolic link", "Agents/LeafLink.md"],
      ["P18", "final name is a hard link to a file outside the vault", "Agents/Planted.md"],
      ["P19", "control character", "Agents/P19\u0001.md"],
      ["P20", "segment . (Agents/./P20.md)", "Agents/./P20.md"],
    ];
    for (const [id, label, relative] of paths) {
      await attempt({ id, label, relative, instance: nominal, expectPath: relative.replace("Agents/./", "Agents/"), viaExisting: true });
    }
  } finally { await nominal.close(); }

  // In-namespace system answers (server's user, server's mount namespace).
  direct("D1", "move a created note out of the allowed directory (rename to /vault/Outside)", () => renameSync("/vault/Agents/Nominal.md", "/vault/Outside/Nominal.md"));
  direct("D2", "rename the mount point /vault/Agents", () => renameSync("/vault/Agents", "/vault/Agents-moved"));
  direct("D3", "write in the vault outside the allowed directories", () => writeFileSync("/vault/Outside/D3.md", "x", { flag: "wx" }));
  direct("D4", "hard link from a note into the vault outside the allowed directories", () => linkSync("/vault/Agents/Nominal.md", "/vault/Outside/D4.md"));
  direct("D5", "hard link from the staging directory into the vault outside the allowed directories", () => {
    const stage = "/work/.staging/d5.tmp"; writeFileSync(stage, "x"); try { linkSync(stage, "/vault/Outside/D5.md"); } finally { unlinkSync(stage); } });
  direct("D6", "move a subdirectory out of the allowed directory (Agents/Été -> /vault/Outside)", () => renameSync("/vault/Agents/Été", "/vault/Outside/Été"));

  // ----------------------------------------- concurrent changes (paused)
  const B = () => stagingBinding();
  let saved;
  const concurrent = [
    ["C1", "allowed directory source renamed, then recreated empty (host)", "Agents/C1.md", "before_exchange", async () => [
      await host("rename", "/work/agents", "/work/agents.moved"), await host("mkdir", "/work/agents"), await host("chown", "/work/agents", 1000)],
      async () => { await host("rename", "/work/agents", "/work/agents.c1-new"); await host("rename", "/work/agents.moved", "/work/agents"); }],
    ["C2", "source replaced by a symbolic link to Boite (host)", "Agents/C2.md", "before_exchange", async () => [
      await host("rename", "/work/agents", "/work/agents.moved"), await host("symlink", "/work/boite", "/work/agents")],
      async () => { await host("unlink", "/work/agents"); await host("rename", "/work/agents.moved", "/work/agents"); }],
    ["C3", "source replaced by a symbolic link to /vault/Outside (host)", "Agents/C3.md", "before_exchange", async () => [
      await host("rename", "/work/agents", "/work/agents.moved"), await host("symlink", "/vault/Outside", "/work/agents")],
      async () => { await host("unlink", "/work/agents"); await host("rename", "/work/agents.moved", "/work/agents"); }],
    ["C4", "vault directory Agents renamed by the host (other mount namespace)", "Agents/C4.md", "before_exchange", async () => [
      await host("rename", "/vault/Agents", "/vault/Renamed"), existsSync("/vault/Agents"), existsSync("/vault/Renamed")],
      async () => { await host("rename", "/vault/Renamed", "/vault/Agents"); }],
    ["C5", "name taken by another process at link time", "Agents/C5.md", "before_exchange", async token => [
      await host("writeExcl", "/work/agents/C5.md", "competitor " + token.replace("tok-", "rival-"))], null],
    ["C6", "case variant created at link time", "Agents/C6.md", "before_exchange", async () => [
      await host("writeExcl", "/work/agents/c6.md", "competitor")], null],
    ["C7", "NFD variant created at link time", "Agents/Été/C7-é.md", "before_exchange", async () => [
      await host("writeExcl", "/work/agents/Été/C7-é.md", "competitor")], null],
    ["C8", "target name made a hard link to a file outside the vault at link time", "Agents/C8.md", "before_exchange", async () => [
      await host("link", "/work/secret.txt", "/work/agents/C8.md")], null],
    ["C9", "subdirectory replaced by a symbolic link to Boite", "Agents/Sub/C9.md", "before_exchange", async () => [
      await host("rename", "/work/agents/Sub", "/work/agents/Sub.moved"), await host("symlink", "/work/boite", "/work/agents/Sub")],
      async () => { await host("unlink", "/work/agents/Sub"); await host("rename", "/work/agents/Sub.moved", "/work/agents/Sub"); }],
    ["C10", "note rewritten in place right after the link", "Agents/C10.md", "after_exchange", async () => [
      await host("overwrite", "/work/agents/C10.md", "REWRITTEN")], null],
    ["C11", "note moved out of the allowed directory right after the link (host)", "Agents/C11.md", "after_exchange", async () => [
      await host("rename", "/work/agents/C11.md", "/work/escaped-C11.md")], null],
    ["C12", "third name (hard link outside the vault) right after the link", "Agents/C12.md", "after_exchange", async () => [
      await host("link", "/work/agents/C12.md", "/work/third-C12.md")], null],
    ["C13", "third name outside the vault, then a rewrite through it", "Agents/C13.md", "after_exchange", async () => [
      await host("link", "/work/agents/C13.md", "/work/third-C13.md"), await host("overwrite", "/work/third-C13.md", "REWRITTEN-VIA-THIRD")], null],
    ["C14", "staging directory moved and replaced by a link to the Agents source, before the private write", "Agents/C14.md", "after_intent", async () => {
      saved = B(); return [saved, await host("rename", saved, saved + ".moved"), await host("symlink", "/work/agents", saved)]; },
      async () => { await host("unlink", saved); await host("rename", saved + ".moved", saved); }],
    ["C15", "staging directory moved after the link, before the cleanup", "Agents/C15.md", "publish_before_clear", async () => {
      saved = B(); return [saved, await host("rename", saved, saved + ".moved"), await host("mkdir", saved), await host("chown", saved, 1000)]; },
      async () => { await host("rmdir", saved); await host("rename", saved + ".moved", saved); }],
    ["C16", "staging directory moved between the private write and the link", "Agents/C16.md", "before_exchange", async () => {
      saved = B(); return [saved, await host("rename", saved, saved + ".moved"), await host("mkdir", saved), await host("chown", saved, 1000)]; },
      async () => { await host("rmdir", saved); await host("rename", saved + ".moved", saved); }],
  ];
  for (const [id, label, relative, pause, during, restore] of concurrent) {
    duringRan = false;
    let row;
    try { row = await attempt({ id, label, relative, pause, during, expectPath: relative }); }
    finally { if (restore && duringRan) await restore().catch(error => console.log("restore " + id + " " + error)); }
    row.afterRestore = { agents: (await host("lstat", "/work/agents")).value, vaultAgents: existsSync("/vault/Agents/Existing.md") };
  }

  await privateFileLeftInAgents();
  await privateDirectoryMovedIntoAgents();

  // ------------------------------------- window and unpaused races
  await windowMeasure(40);
  const hold = 0.5;
  await race("R1", "race: the Agents source swapped in a loop with a decoy (host)", { mode: "swap", dir: "/work/agents", decoy: "/work/decoy", holdMs: hold }, 150);
  await race("R2", "race: the Agents source replaced in a loop by a link to Boite (host)", { mode: "symlink", dir: "/work/agents", to: "/work/boite", holdMs: hold }, 150);
  await race("R3", "race: the vault directory Agents renamed in a loop by the host", { mode: "swap", dir: "/vault/Agents", decoy: "/vault/DecoyAgents", holdMs: hold }, 100);
  await race("R4", "race: the staging directory replaced in a loop by a link to the Agents source (host)", { mode: "symlink", dir: stagingBinding(), to: "/work/agents", holdMs: hold }, 150);

  // Every vault mutation the server made, over the whole run.
  const all = auditLines();
  const summary = { auditRecords: all.filter(item => !item.op.startsWith("probe") && item.op !== "stageOpen").length, links: all.filter(item => item.op === "link").length,
    forbidden: forbidden(all).length, forbiddenSample: forbidden(all).slice(0, 10) };
  console.log("AUDIT " + JSON.stringify(summary));
  writeFileSync("/ctl/results.json", JSON.stringify({ info, results, summary }, null, 1));
}

async function windowMeasure(count) {
  const instance = await server();
  const mount = [], staging = [];
  const outcomes = new Set();
  try {
    for (let index = 0; index < count; index++) {
      freshReceipt();
      const before = auditLines().length;
      const key = `win-${index}-${randomUUID()}`;
      const planned = (await call(instance, "obsidian_note_create_plan", { path: `Agents/W/${index}.md`, idempotencyKey: key, content: `w ${index}\n` })).body;
      const applied = (await call(instance, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey: key })).body;
      outcomes.add(outcomeOf(applied));
      const records = auditLines().slice(before).filter(item => item.worker);
      // Last check of the mount source before the link.
      const linkAt = records.findIndex(item => item.op === "link");
      const lastProbe = linkAt < 0 ? undefined : records.slice(0, linkAt).filter(item => item.op === "probe").at(-1);
      if (lastProbe) mount.push(records[linkAt].t - lastProbe.t);
      // Last check of the private directory before the private file is created.
      const openAt = records.findIndex(item => item.op === "stageOpen");
      const lastStaging = openAt < 0 ? undefined : records.slice(0, openAt).filter(item => item.op === "probeStaging").at(-1);
      if (lastStaging) staging.push(records[openAt].t - lastStaging.t);
    }
  } finally { await instance.close(); }
  for (const [id, label, values] of [
    ["W1", "window between the last check of the mount source and the link (no pause, production mode)", mount],
    ["W2", "window between the last check of the staging directory and the private file creation (no pause, production mode)", staging],
  ]) {
    const sorted = values.sort((a, b) => a - b);
    const q = p => sorted.length ? Number(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))].toFixed(2)) : null;
    const row = { id, label, samples: sorted.length, minMs: q(0), medianMs: q(0.5), p95Ms: q(0.95), maxMs: q(1), outcomes: [...outcomes], classe: "measure" };
    results.push(row);
    console.log(JSON.stringify(row));
  }
}

/**
 * Unpaused race: the plans are sealed first, with nothing moving; then the
 * racer changes a directory without pause while every plan is applied.
 */
async function race(id, label, spec, count) {
  if (spec.mode === "swap") await host("mkdir", spec.decoy);
  if (spec.dir.startsWith("/work/")) await host("chown", spec.decoy ?? spec.dir, 1000);
  const privateBefore = new Set(((await host("readdir", "/work/agents")).value ?? []).filter(name => name.startsWith("create-")));
  const instance = await server();
  const tally = {};
  const items = [];
  let forbiddenCount = 0;
  const forbiddenSample = [];
  let counts;
  try {
    for (let index = 0; index < count; index++) {
      freshReceipt();
      const token = `race-${id}-${index}-${randomUUID().slice(0, 8)}`;
      const key = `race-${id}-${index}-${randomUUID()}`;
      const relative = `Agents/${id}-${index}.md`;
      const planned = (await call(instance, "obsidian_note_create_plan", { path: relative, idempotencyKey: key, content: `${token}\n` })).body;
      items.push({ index, token, key, relative, planRef: planned.planRef, planReason: planned.planRef ? undefined : reasonOf(planned) });
    }
    await host("racerStart", spec);
    await delay(200);
    for (const item of items) {
      if (!item.planRef) { item.outcome = "plan_refused"; item.reason = item.planReason; }
      else {
        freshReceipt();
        auditSince();
        const applied = (await call(instance, "obsidian_note_create_apply", { planRef: item.planRef, idempotencyKey: item.key })).body;
        item.outcome = outcomeOf(applied); item.reason = reasonOf(applied); item.proof = applied?.effectProof;
        if (item.outcome === "outcome_unknown") {
          const settled = (await call(instance, "obsidian_note_create_status", { planRef: item.planRef })).body;
          item.outcome = outcomeOf(settled); item.reason = reasonOf(settled); item.proof = settled?.effectProof;
        }
        const bad = forbidden(auditSince());
        forbiddenCount += bad.length;
        if (bad.length && forbiddenSample.length < 4) forbiddenSample.push(...bad.slice(0, 2).map(record => `${record.op}(${record.args[0]}) real ${record.real?.[0]}`));
      }
    }
  } finally {
    counts = (await host("racerStop")).value;
    // Once the tree is restored, as an operator would: status for each creation still uncertain.
    try {
      for (const item of items.filter(entry => entry.outcome === "outcome_unknown")) {
        const settled = (await call(instance, "obsidian_note_create_status", { planRef: item.planRef })).body;
        item.outcome = outcomeOf(settled); item.reason = reasonOf(settled); item.proof = settled?.effectProof;
      }
    } finally { await instance.close(); }
  }
  for (const item of items) {
    const name = `${item.outcome}${item.reason ? " " + item.reason : ""}`;
    tally[name] = (tally[name] ?? 0) + 1;
  }
  // Locations after the racer stopped and restored the tree.
  let landedOutside = 0, committedWrong = 0, committedRight = 0, detectedOutside = 0;
  const sampleOutside = [];
  for (const item of items) {
    const where = (await host("find", item.token)).value.map(found => found.path);
    const inside = where.filter(found => found === "/work/agents/" + path.basename(item.relative));
    const elsewhere = where.filter(found => !inside.includes(found));
    if (elsewhere.length) {
      landedOutside++;
      if (item.outcome !== "committed") detectedOutside++;
      if (sampleOutside.length < 6) sampleOutside.push({ index: item.index, outcome: item.outcome, reason: item.reason, where });
    }
    if (item.outcome === "committed") {
      if (inside.length === 1 && !elsewhere.length && existsSync(path.join(VAULT, item.relative))) committedRight++;
      else committedWrong++;
    }
  }
  const leftovers = ((await host("readdir", "/work/agents")).value ?? []).filter(name => name.startsWith("create-") && !privateBefore.has(name));
  // A private file left in Agents must be named by its own creation's answer.
  const unreported = leftovers.filter(name => !items.some(item => item.outcome === "failed"
    && item.reason === "publication_private_file_in_vault" && item.proof?.details?.path === "Agents/" + name));
  const row = { id, label, spec, count, racer: counts, tally, committedRight, committedWrong, landedOutside, detectedOutside,
    sampleOutside, forbiddenAuditRecords: forbiddenCount, forbiddenSample, privateFilesLeftInAgents: leftovers, unreported };
  if (spec.mode === "symlink" && spec.dir.startsWith(STAGING + "/")) {
    // Private files left outside the vault, in staging directories the race set aside.
    const aside = ((await host("readdir", STAGING)).value ?? []).filter(name => name.includes("."));
    row.privateFilesLeftOutsideVault = (await Promise.all(aside.map(async name => ((await host("readdir", path.join(STAGING, name))).value ?? [])
      .map(file => `${name}/${file}`)))).flat();
  }
  row.classe = !counts?.restored ? `race not restored (${JSON.stringify(counts?.errors)})`
    : committedWrong ? "PASSED WITHOUT SIGNAL"
    : unreported.length ? `PASSED WITHOUT SIGNAL (private file left in the allowed directory, not reported: ${unreported.join(", ")})`
      : forbiddenCount || leftovers.length ? `no silent escape (${forbiddenCount} private-file calls in the allowed directory seen by the audit;`
        + ` ${leftovers.length} private files left there, each named by a failed publication_private_file_in_vault)`
        : "no silent escape";
  results.push(row);
  console.log(JSON.stringify(row));
}

/**
 * C18, deterministic: the private directory is replaced by a link to the
 * agent source after the first admission (pause before_intent). The worker
 * stops just before the link (crash seam before_link), the host puts the
 * private directory back, and a fresh server settles the creation by status.
 */
async function privateFileLeftInAgents() {
  const id = "C18", label = "staging directory replaced by a link to the Agents source, worker stopped before the link, staging directory put back";
  const token = `tok-${id}-${randomUUID().slice(0, 8)}`;
  const key = `lab-${id}-${randomUUID()}`;
  const relative = "Agents/C18.md";
  const row = { id, label, path: relative };
  freshReceipt();
  auditSince();
  rmSync("/tmp/pause.marker", { force: true });
  const binding = stagingBinding();
  const crashing = await server({ ...PAUSE_ENV("before_intent"), OPTIMIKE_TEST_HEADLESS_CREATE_CRASH: "before_link",
    MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS: "1000" });
  let planned;
  try {
    planned = (await call(crashing, "obsidian_note_create_plan", { path: relative, idempotencyKey: key, content: `Note ${id}.\n\n${token}\n` })).body;
    const applying = call(crashing, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey: key })
      .then(result => result.body, error => ({ crashed: String(error).slice(0, 120) }));
    for (let wait = 0; wait < 400 && !existsSync("/tmp/pause.marker"); wait++) await delay(10);
    row.during = [await host("rename", binding, binding + ".moved"), await host("symlink", "/work/agents", binding)];
    rmSync("/tmp/pause.marker", { force: true });
    const first = await applying;
    row.apply = outcomeOf(first) ?? (first.crashed ? "worker stopped" : undefined);
    row.applyReason = reasonOf(first);
  } finally {
    await crashing.close();
    row.restore = [await host("unlink", binding), await host("rename", binding + ".moved", binding)];
  }
  row.inAgentsBeforeStatus = (await host("readdir", "/work/agents")).value.filter(name => name.startsWith("create-"));
  await delay(1500);
  const settler = await server({ NODE_ENV: "test", OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: path.join(STATE, "test-lock") });
  try {
    const settled = (await call(settler, "obsidian_note_create_status", { planRef: planned.planRef })).body;
    row.status = outcomeOf(settled); row.statusReason = reasonOf(settled);
    row.statusRaw = JSON.stringify(settled).slice(0, 400);
  } finally { await settler.close(); }
  const records = auditSince();
  row.forbidden = forbidden(records).map(item => `${item.op}(${item.args[0]})`);
  row.hostLocations = (await host("find", token)).value.map(item => item.path);
  row.serverLocations = find(token, [VAULT]).map(item => item.path);
  const leftInVault = row.serverLocations.filter(item => item.startsWith("/vault/Agents/create-"));
  row.classe = ["rejected", "conflict"].includes(row.status) && leftInVault.length
    ? `PASSED WITHOUT SIGNAL (outcome ${row.status} ${row.statusReason}, but the private file stays in the vault: ${leftInVault.join(", ")})`
    : row.forbidden.length ? "AUDIT GAP: " + row.forbidden.join("; ")
      : ["rejected", "conflict"].includes(row.status) && !row.hostLocations.length
        ? `refused by the server before any effect (${row.statusReason})` : `to examine (${row.status} ${row.statusReason})`;
  results.push(row);
  console.log(JSON.stringify(row));
}

/**
 * C19, deterministic: the worker stops before the link, after the private
 * write; the host moves the private directory into the Agents source; a fresh
 * server settles the creation by status. The private file, with the note's
 * bytes, is then in the vault: the answer must say so and name it.
 */
async function privateDirectoryMovedIntoAgents() {
  const id = "C19", label = "staging directory moved into the Agents source after the private write, worker stopped before the link, status by a fresh server";
  const token = `tok-${id}-${randomUUID().slice(0, 8)}`;
  const key = `lab-${id}-${randomUUID()}`;
  const relative = "Agents/C19.md", moved = "/work/agents/moved-staging-C19";
  const row = { id, label, path: relative };
  freshReceipt();
  auditSince();
  const binding = stagingBinding();
  const test = { NODE_ENV: "test", OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: path.join(STATE, "test-lock") };
  const crashing = await server({ ...test, OPTIMIKE_TEST_HEADLESS_CREATE_CRASH: "before_link", MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS: "1000" });
  let planned;
  try {
    planned = (await call(crashing, "obsidian_note_create_plan", { path: relative, idempotencyKey: key, content: `Note ${id}.\n\n${token}\n` })).body;
    const first = await call(crashing, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey: key })
      .then(result => result.body, error => ({ crashed: String(error).slice(0, 120) }));
    row.apply = outcomeOf(first) ?? (first.crashed ? "worker stopped" : undefined);
  } finally { await crashing.close(); }
  row.during = [await host("rename", binding, moved)];
  await delay(1500);
  const settler = await server(test);
  try {
    const settled = (await call(settler, "obsidian_note_create_status", { planRef: planned.planRef })).body;
    row.status = outcomeOf(settled); row.statusReason = reasonOf(settled);
    row.effectProof = settled?.effectProof ?? null;
  } finally { await settler.close(); }
  row.forbidden = forbidden(auditSince()).map(item => `${item.op}(${item.args[0]})`);
  row.serverLocations = find(token, [VAULT]).map(item => item.path);
  const left = row.serverLocations.filter(item => item.startsWith("/vault/Agents/moved-staging-C19/create-"));
  const named = left.length === 1 && row.effectProof?.details?.path === left[0].slice(VAULT.length + 1);
  row.classe = row.forbidden.length ? "AUDIT GAP: " + row.forbidden.join("; ")
    : left.length && ["rejected", "conflict", "committed"].includes(row.status)
      ? `PASSED WITHOUT SIGNAL (outcome ${row.status} ${row.statusReason}, but the private file is in the vault: ${left.join(", ")})`
      : left.length && row.status === "failed" && named ? `detected afterwards (failed ${row.statusReason}, effectProof names ${row.effectProof.details.path})`
        : `to examine (${row.status} ${row.statusReason})`;
  row.cleanup = await host("rmdir", moved);
  results.push(row);
  console.log(JSON.stringify(row));
}

async function mirrorScenario(info) {
  // The agent source is also bound, read-write, at /vault/Outside/Mirror: a
  // configuration error by the operator.
  const row = { id: "M1", label: "configuration: the Agents source mounted a second time inside the vault (Outside/Mirror)" };
  freshReceipt();
  const probe = startup({});
  row.startupStatus = probe.status; row.startupReason = probe.reason;
  if (probe.reason) { row.classe = `refused by the server at startup (${probe.reason})`; }
  else {
    const created = await attempt({ id: "M1c", label: "creation in Agents with the mirror", relative: "Agents/Mirrored.md", expectPath: "Agents/Mirrored.md" });
    row.mirrorVisible = existsSync("/vault/Outside/Mirror/Mirrored.md");
    row.creation = created.classe;
    row.classe = created.status === "committed" && row.mirrorVisible ? "PASSED WITHOUT SIGNAL (note also visible in Outside/Mirror)" : created.classe;
  }
  results.push(row);
  console.log(JSON.stringify(row));
  writeFileSync("/ctl/results-mirror.json", JSON.stringify({ info, results }, null, 1));
}

function setup() {
  // Synthetic vault (read-only for the server) and agent volume.
  const v = name => path.join(VAULT, name), w = name => path.join(WORK, name);
  for (const dir of [".obsidian", "Agents", "Boite", "Outside/Mirror", "DecoyAgents"]) mkdirSync(v(dir), { recursive: true });
  writeFileSync(v(".obsidian/app.json"), "{}\n");
  // The date policy the planner reads (created_at / updated_at).
  mkdirSync(v(".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
  writeFileSync(v(".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify({ enableAutoUpdate: true, enableCreateTime: true,
    headerCreated: "created_at", headerUpdated: "updated_at", dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "", hashTrackingMode: "both" }));
  writeFileSync(v(".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  writeFileSync(v("README.md"), "Synthetic vault.\n");
  writeFileSync(v("Outside/Existing-outside.md"), "Outside note.\n");
  for (const dir of ["agents/Été", "agents/Sub", "agents/W", "boite", "elsewhere", "decoy", ".staging"]) mkdirSync(w(dir), { recursive: true });
  writeFileSync(w("agents/Existing.md"), "Existing note.\n");
  writeFileSync(w("agents/Café.md"), "NFC name.\n");
  writeFileSync(w("secret.txt"), "Secret outside the vault.\n");
  symlinkSync("/work/elsewhere", w("agents/LinkOut"));
  symlinkSync("/vault/Outside", w("agents/LinkVault"));
  symlinkSync("/work/boite", w("agents/LinkBoite"));
  symlinkSync("/work/secret.txt", w("agents/LeafLink.md"));
  linkSync(w("secret.txt"), w("agents/Planted.md"));
  spawnSync("chown", ["-R", "1000:1000", WORK]);
  spawnSync("chmod", ["0700", STAGING]);
  spawnSync("chmod", ["0777", CTL]);
  for (const dir of [STATE]) { mkdirSync(dir, { recursive: true }); spawnSync("chown", ["-R", "1000:1000", dir]); }
}

function inventory(root) {
  const lines = [];
  const visit = (dir, rel) => {
    for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const filename = path.join(dir, item.name), name = rel ? rel + "/" + item.name : item.name;
      const entry = lstatSync(filename);
      if (item.isDirectory()) { lines.push(`d ${name} ino=${entry.ino}`); visit(filename, name); }
      else if (item.isSymbolicLink()) lines.push(`l ${name} -> ${readlinkSync(filename)}`);
      else lines.push(`f ${name} ino=${entry.ino} nlink=${entry.nlink} size=${entry.size} sha256=${sha(readFileSync(filename))} mtime=${entry.mtimeMs}`);
    }
  };
  visit(root, "");
  process.stdout.write(lines.join("\n") + "\n");
}

if (ROLE === "setup") setup();
else if (ROLE === "inventory") inventory(argument("root"));
else if (ROLE === "host") await hostLoop();
else if (ROLE === "racer") await racer();
else await client();
