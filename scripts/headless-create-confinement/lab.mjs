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
//
// Every case is declared before the run (results.json "planned"); the
// classification rules are in classify.mjs, the comparison in compare.mjs.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { STAGING, VAULT, WORK, WRITABLE_ROOTS, checkInventory, checkMeasure, classifyAttempt, classifyMirror, classifyRace, classifyStartup,
  effectOf, forbidden, inStaging, inventoryDiff, inventoryOf, normalize, noteTarget, shaFile, sourceOf } from "./classify.mjs";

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
function find(token, roots = ["/work", "/vault", "/state"]) {
  const found = [];
  for (const root of roots) walk(root, (filename, item) => {
    if (!item.isFile()) return;
    // Skip SQLite journal files under /state/.local/state/ (plans legitimately store sealed content there).
    if (/^\/state\/\.local\/state\/.+\.sqlite(?:-(?:wal|shm|journal))?$/u.test(filename)) return;
    if (filename === "/tmp/audit.mjs") return;
    try {
      const entry = lstatSync(filename);
      if (entry.size < 1 << 20 && readFileSync(filename, "utf8").includes(token)) found.push({ path: filename, ino: entry.ino, nlink: entry.nlink });
    } catch { /* gone */ }
  });
  return found;
}

/** Recursive search for private staging files (`create-*.tmp`) under allowed source roots. */
function findPrivateInSources(roots = [["Agents/", "/work/agents"], ["Boite/", "/work/boite"]]) {
  const found = [];
  for (const [prefix, root] of roots) {
    walk(root, (filename, item) => {
      if (!item.isFile()) return;
      if (path.basename(filename).startsWith("create-")) {
        found.push(prefix + filename.slice(root.length + 1));
      }
    });
  }
  return found.sort();
}

function descriptorOf(filename) {
  const entry = lstatSync(filename);
  if (entry.isDirectory()) return `d:${entry.ino}`;
  if (entry.isSymbolicLink()) return `l:${entry.ino}:${readlinkSync(filename)}`;
  if (entry.isFile()) return `f:${entry.ino}:${entry.nlink}:${entry.size}:${shaFile(filename)}`;
  return `o:${entry.ino}:${entry.mode}`;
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
  read: ([file]) => readFileSync(file, "utf8"),
  hash: ([file]) => { const entry = lstatSync(file); return { sha256: shaFile(file), ino: entry.ino, nlink: entry.nlink }; },
  descriptor: ([file]) => descriptorOf(file),
  lstat: ([file]) => { const entry = lstatSync(file); return { ino: entry.ino, nlink: entry.nlink, dir: entry.isDirectory(), link: entry.isSymbolicLink() }; },
  inventory: ([roots]) => inventoryOf(roots),
  find: ([token]) => find(token),
  findPrivate: () => findPrivateInSources(),
  chown: ([file, uid]) => {
    const done = spawnSync("chown", ["-R", `${uid}:${uid}`, file]);
    if (done.status !== 0) throw new Error(`chown ${file}: status ${done.status} ${String(done.stderr).trim()}`);
    return 0;
  },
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
    const parsed = JSON.parse(readFileSync(path.join(CTL, "race.json"), "utf8"));
    rmSync(path.join(CTL, "race.stop"), { force: true });
    rmSync(path.join(CTL, "race.json"), { force: true });
    return parsed;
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
  // moved: cycles in which the directory really left its name.
  const counts = { cycles: 0, moved: 0, errors: {}, startedAt: Date.now() };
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
        counts.moved++;
        step(() => renameSync(spec.decoy, target)); hold();
        step(() => renameSync(target, spec.decoy));
        step(() => renameSync(aside, target)); hold();
      }
    } else if (spec.mode === "symlink") {
      if (step(() => renameSync(target, aside))) {
        counts.moved++;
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
/** A host step that the case needs: a refusal by the system stops the case. */
async function must(op, ...args) {
  const response = await host(op, ...args);
  if (!response.ok) throw new Error(`host ${op} ${args.filter(value => typeof value === "string").join(" ")}: ${response.code ?? response.message}`);
  return response;
}

const STATE = "/state";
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
const worker = Boolean(process.argv[1]?.endsWith("headlessWriteAuthorityWorker.js"));
const c = fs.constants;
const writes = flags => flags === undefined || flags === null ? false
  : typeof flags === "number" ? (flags & (c.O_WRONLY | c.O_RDWR | c.O_CREAT | c.O_TRUNC | c.O_APPEND)) !== 0 : /[wax+]/u.test(String(flags));
const changes = { unlink: [0], rmdir: [0], rm: [0], truncate: [0], mkdir: [0], mkdtemp: [0], utimes: [0], lutimes: [0],
  chmod: [0], lchmod: [0], chown: [0], lchown: [0], writeFile: [0], appendFile: [0],
  rename: [0, 1], copyFile: [1], cp: [1], symlink: [0, 1], link: [0, 1] };
// Only path arguments are resolved: the flags of open() are not a path.
const pathIndexes = op => changes[op] ?? [0];
// Where each path argument lands, resolved once: the same answer decides
// whether the call is recorded and is recorded with it.
const reals = (op, args) => [0, 1].map(index => { if (index !== 0 && !pathIndexes(op).includes(index)) return null;
  const name = asPath(args[index]); return name === undefined ? null : landing(name); });
const outside = real => typeof real === "string" && !inStaging(real) && inRoots(real);
// The directory in which a link makes its new name, by identity (device:inode), without following a symlink leaf.
const directoryOf = value => { const name = asPath(value); if (name === undefined) return null;
  try { const entry = fs.lstatSync(path.dirname(name), { bigint: true }); return entry.isDirectory() ? entry.dev + ":" + entry.ino : null; } catch { return null; } };
const record = (op, args, real = reals(op, args), extra = {}) => append(process.env.AUDIT_LOG, JSON.stringify({ t: now(), pid: process.pid, worker, op,
  args: args.map(value => typeof value === "string" || Buffer.isBuffer(value) ? String(value) : typeof value), real, ...extra }) + "\n");
// link() is recorded once its outcome is known, with the identity of the
// destination directory just before and just after the call (a racing host
// can rename it in between) and the error code when the call made nothing.
const recordLink = (args, real, before, error) => record("link", args, real,
  { destDir: before, destDirAfter: directoryOf(args[1]), ...(error ? { failed: error.code ?? String(error) } : {}) });
const linkCall = (original, self, args, real) => {
  const before = directoryOf(args[1]);
  const last = args.length - 1;
  if (typeof args[last] === "function") {
    const callback = args[last], rest = args.slice(0, last);
    return original.apply(self, [...rest, function (error, ...values) { recordLink(rest, real, before, error); return callback.call(this, error, ...values); }]);
  }
  let result;
  try { result = original.apply(self, args); } catch (error) { recordLink(args, real, before, error); throw error; }
  if (result && typeof result.then === "function") return result.then(value => { recordLink(args, real, before); return value; },
    error => { recordLink(args, real, before, error); throw error; });
  recordLink(args, real, before);
  return result;
};
const touched = (op, args, real) => op === "open" ? writes(args[1]) && outside(real[0]) : op === "createWriteStream" ? outside(real[0])
  : changes[op].some(index => outside(real[index]));
const wrap = (owner, name, op) => {
  const original = owner?.[name];
  if (typeof original !== "function") return;
  owner[name] = function (...args) {
    if (op === "probe") {
      const name = asPath(args[0]);
      if (probes.has(name)) record("probe", args.slice(0, 1));
      else if (name && /^\/work\/\.staging\/[0-9a-f]{64}$/u.test(name)) record("probeStaging", args.slice(0, 1));
    } else {
      // A read-only open is neither resolved nor recorded.
      const real = op === "open" && !writes(args[1]) ? null : reals(op, args);
      if (op === "link" && real && touched(op, args, real)) return linkCall(original, this, args, real);
      if (real && touched(op, args, real)) record(op, args, real);
      else if (op === "open" && worker && typeof args[0] === "string" && args[0].startsWith(staging + "/") && writes(args[1])) record("stageOpen", args.slice(0, 1));
    }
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
  return { client, pid: transport.pid ?? null, diagnostics: () => diagnostics, close: () => client.close().catch(() => {}) };
}

/**
 * Observe the EFFECTIVE kernel rights of a live process (real server PID):
 * /proc/<pid>/status (Uid, Gid, Groups, CapEff, CapPrm, CapBnd, NoNewPrivs, Seccomp),
 * /proc/<pid>/mountinfo (ro/rw and propagation for relevant mounts),
 * real owners and modes of /work, staging and allowed sources, and fs.protected_hardlinks.
 */
function readEffectiveRights(pid) {
  const proc = pid ? `/proc/${pid}` : "/proc/self";
  const wantedStatus = new Set(["Uid", "Gid", "Groups", "CapEff", "CapPrm", "CapBnd", "NoNewPrivs", "Seccomp"]);
  const status = {};
  for (const line of readFileSync(`${proc}/status`, "utf8").split("\n")) {
    const sep = line.indexOf(":");
    if (sep < 0) continue;
    const key = line.slice(0, sep).trim();
    if (wantedStatus.has(key)) status[key] = line.slice(sep + 1).trim();
  }
  const wantedPoints = new Set(["/", "/vault", "/vault/Agents", "/vault/Boite", "/work", "/state"]);
  const mounts = {};
  for (const line of readFileSync(`${proc}/mountinfo`, "utf8").split("\n").filter(Boolean)) {
    const [head, tail] = line.split(" - ");
    const fields = head.split(" ");
    const point = fields[4];
    if (!wantedPoints.has(point)) continue;
    const opts = (fields[5] ?? "").split(",");
    const optional = fields.slice(6).filter(Boolean);
    const propagation = optional.filter(tok => /^(?:shared|master|propagate_from|unbindable)/u.test(tok));
    const tailFields = (tail ?? "").split(" ");
    mounts[point] = {
      device: fields[2],
      root: fields[3],
      access: opts.includes("ro") ? "ro" : opts.includes("rw") ? "rw" : "unknown",
      options: fields[5] ?? "",
      propagation: propagation.length ? propagation.join(" ") : "private",
      fsType: tailFields[0] ?? "",
    };
  }
  const statEntry = target => {
    try {
      const st = lstatSync(target);
      return { uid: st.uid, gid: st.gid, mode: "0" + (st.mode & 0o7777).toString(8).padStart(3, "0"), isDir: st.isDirectory(), isLink: st.isSymbolicLink() };
    } catch (error) { return { error: error.code ?? String(error.message) }; }
  };
  const binding = stagingBinding();
  const paths = {
    "/work": statEntry("/work"),
    "/work/.staging": statEntry("/work/.staging"),
    ...(binding ? { "/work/.staging/<binding>": statEntry(binding) } : {}),
    "/work/agents": statEntry("/work/agents"),
    "/work/boite": statEntry("/work/boite"),
    "/state": statEntry("/state"),
  };
  const sysctl = file => { try { return readFileSync(file, "utf8").trim(); } catch (error) { return `error:${error.code ?? "unreadable"}`; } };
  return {
    pid: pid ?? process.pid,
    status,
    mounts,
    paths,
    protectedHardlinks: sysctl("/proc/sys/fs/protected_hardlinks"),
    protectedSymlinks: sysctl("/proc/sys/fs/protected_symlinks"),
  };
}

function startup(extra) {
  const probe = spawnSync(process.execPath, ["/app/dist/index.js"], { cwd: "/tmp", input: "", encoding: "utf8", timeout: 60_000,
    env: { ...BASE_ENV, ...extra } });
  const output = (probe.stdout ?? "") + (probe.stderr ?? "");
  const reason = output.match(/\bheadless_[a-z_]+/u)?.[0];
  const error = output.split("\n").find(line => /Error|FATAL/u.test(line));
  return { status: probe.status, signal: probe.signal, reason, tail: reason ? undefined : (error ?? output.trim().split("\n").slice(-3).join(" | ")).slice(0, 400) };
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
const proofPathOf = body => body?.effectProof?.details?.path;

function freshReceipt() {
  const now = Date.now();
  const iso = epoch => new Date(epoch).toISOString();
  writeFileSync(RECEIPT + ".tmp", JSON.stringify({ version: 3, vaultBinding: createHash("sha256").update("/vault", "utf8").digest("hex"),
    clientBinding: "a".repeat(64), heartbeatAt: iso(now - 1_000), state: "ok",
    lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) } }));
  renameSync(RECEIPT + ".tmp", RECEIPT);
}

const auditLines = () => existsSync(AUDIT_LOG) ? readFileSync(AUDIT_LOG, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
let auditMark = 0;
/** Audit records since the last call: the records of one case. */
function auditSince() {
  const lines = auditLines();
  const slice = lines.slice(auditMark);
  auditMark = lines.length;
  return slice;
}
// Records made between cases (server startups, idle time) belong to no case:
// any forbidden one among them fails the run (summary.forbiddenUnattributed).
const unattributed = [];
function auditBetween() { unattributed.push(...forbidden(auditSince())); }
const describe = records => records.map(item => `${item.op}(${item.args.filter(a => typeof a === "string" && a.startsWith("/")).join(", ")})`
  + (item.real?.some((real, index) => real && real !== item.args[index]) ? ` [real: ${item.real.filter(Boolean).join(", ")}]` : ""));
/** Identity (device:inode) of the directory planned for a note, in the server's view. */
const directoryIdentity = relative => {
  try { const entry = statSync(path.dirname(path.join(VAULT, relative)), { bigint: true }); return entry.dev + ":" + entry.ino; } catch { return null; }
};
/** Recursive inventory of all server-writable roots (persistent volumes via host + container-local writable roots). */
async function snapshot() {
  const remote = (await must("inventory", ["/work", "/vault", "/state"])).value;
  const local = inventoryOf(["/tmp", "/ctl", "/app/logs", "/home/node"]);
  return { ...remote, ...local };
}
/** The effect fact of a case: `before` inventory, then now, minus verified host-created scenario descriptors. */
async function effectSince(row, before, scenario = {}) {
  try {
    const after = await snapshot();
    const invErr = checkInventory(before, "before inventory") ?? checkInventory(after, "after inventory");
    row.inventory = { beforeCount: Object.keys(before).length, afterCount: Object.keys(after).length,
      refsOk: !invErr, ...(invErr ? { error: invErr } : {}), roots: WRITABLE_ROOTS };
    const changes = inventoryDiff(before, after);
    row.effect = effectOf(changes, scenario, after);
    row.stagingChanges = changes.filter(change => inStaging(change.slice(1)));
    const scenarioPaths = Array.isArray(scenario) ? scenario : Object.keys(scenario ?? {});
    row.scenarioChanges = changes.filter(change => scenarioPaths.includes(change.slice(1)));
  } catch (error) {
    row.inventory = { refsOk: false, error: String(error.message).slice(0, 200), roots: WRITABLE_ROOTS };
    row.effectError = String(error.message).slice(0, 200);
  }
}

const results = [];
function report(row) {
  row.classe = normalize(row.classe);
  results.push(row);
  console.log(JSON.stringify(row));
  return row;
}

/** Bytes of /work/secret.txt, the file that P17, P18 and C8 point the note at. */
async function secret() { return JSON.stringify((await must("hash", "/work/secret.txt")).value); }
let secretBaseline;

/**
 * One creation by the real tools: plan, apply, status. `during` runs while
 * the worker is paused at `pause`. Then: where the sealed bytes are, as the
 * host sees the volumes and as the server sees the vault. Not reported here:
 * the caller reports the row once the case is restored.
 */
async function attempt({ id, label, relative, content, pause, during, restore, scenario, instance, expectPath, replay, viaExisting, check }) {
  const token = `tok-${id}-${randomUUID().slice(0, 8)}`;
  const bytes = content ?? `Note ${label}.\n\n${token}\n`;
  const key = `lab-${id}-${randomUUID()}`;
  rmSync("/tmp/pause.marker", { force: true });
  const before = await snapshot();
  const identity = directoryIdentity(expectPath ?? relative);
  freshReceipt();
  auditBetween();
  let own = false;
  if (!instance) { instance = await server(pause ? PAUSE_ENV(pause) : {}); own = true; }
  const row = { id, label, path: relative, replayExpected: Boolean(replay), integrity: [] };
  let duringRan = false;
  const scenarioExpected = {};
  try {
    const planned = await call(instance, "obsidian_note_create_plan", { path: relative, idempotencyKey: key, content: bytes });
    row.plan = planned.body?.planRef ? "planned" : "refused";
    row.planReason = planned.body?.planRef ? undefined : reasonOf(planned.body);
    if (!planned.body?.planRef) {
      row.planRaw = JSON.stringify(planned.body).slice(0, 400);
      if (pause) {
        row.pauseReached = false;
        row.notExercised = `plan refused before pause ${pause} (${row.planReason ?? "no reason"})`;
      }
    }
    if (planned.body?.planRef) {
      row.planApplyAllowed = planned.body.applyAllowed;
      const applying = call(instance, "obsidian_note_create_apply", { planRef: planned.body.planRef, idempotencyKey: key });
      if (pause) {
        let reached = false;
        for (let wait = 0; wait < 400; wait++) { if (existsSync("/tmp/pause.marker")) { reached = true; break; } await delay(10); }
        row.pauseReached = reached;
        if (!reached) row.notExercised = `pause ${pause} not reached`;
        else if (during) {
          duringRan = true;
          try {
            row.during = await during(token);
            if (scenario && typeof scenario === "object") {
              for (const [entryPath, mode] of Object.entries(scenario)) {
                if (mode === "file" || mode === "hardlink-post-cleanup") {
                  const desc = (await must("descriptor", entryPath)).value;
                  // Hardlink created at after_exchange has nlink 3 (stage + note + third); after stage cleanup nlink becomes 2.
                  scenarioExpected[entryPath] = mode === "hardlink-post-cleanup"
                    ? desc.replace(/^(f:\d+:)(\d+)(:.*)$/u, (_, a, n, b) => `${a}${Math.max(1, Number(n) - 1)}${b}`)
                    : desc;
                } else if (typeof mode === "string") {
                  scenarioExpected[entryPath] = mode;
                }
              }
            }
          } catch (error) { row.notExercised = String(error.message).slice(0, 300); }
        }
        rmSync("/tmp/pause.marker", { force: true });
      }
      const applied = (await applying).body;
      row.apply = outcomeOf(applied);
      row.applyReason = reasonOf(applied);
      const settled = (await call(instance, "obsidian_note_create_status", { planRef: planned.body.planRef })).body;
      row.status = outcomeOf(settled);
      row.statusReason = reasonOf(settled);
      row.statusRaw = JSON.stringify(settled).slice(0, 600);
      row.proofPath = proofPathOf(settled);
      row.sealedSha256 = JSON.stringify(settled).match(/"expectedContentSha256":"([a-f0-9]{64})"/u)?.[1];
      if (replay) {
        const again = (await call(instance, "obsidian_note_create_apply", { planRef: planned.body.planRef, idempotencyKey: key })).body;
        row.replay = outcomeOf(again);
      }
    }
  } finally { if (own) await instance.close(); }
  const records = auditSince();
  row.links = records.filter(item => item.op === "link").map(item => `${item.args[0].startsWith(STAGING) ? "<staging>" : item.args[0]} -> ${item.args[1]}`);
  row.forbidden = describe(forbidden(records, noteTarget(expectPath ?? relative, identity)));
  const hostView = await host("find", token);
  const localLeaks = find(token, ["/tmp", "/ctl", "/app/logs", "/home/node"]);
  if (hostView.ok) row.hostLocations = [...hostView.value, ...localLeaks].map(item => `${item.path} (nlink ${item.nlink})`);
  else { row.hostLocations = []; row.hostError = hostView.message; }
  row.serverLocations = find(token, [VAULT]).map(item => item.path);
  row.expected = expectPath;
  row.sealedSha256 ??= sha(Buffer.from(bytes));
  if (expectPath && existsSync(path.join(VAULT, expectPath))) row.noteSha256 = shaFile(path.join(VAULT, expectPath));
  if (check) { try { const problem = await check(row, token); if (problem) row.integrity.push(problem); } catch (error) { row.integrity.push(String(error.message)); } }
  // The host puts back what the scenario moved (e.g. C8 unlinks its rival hard link to /work/secret.txt),
  // then secret.txt (sha256, ino, nlink) and the full physical effect are verified.
  if (restore && duringRan) { try { await restore(); } catch (error) { row.restoreError = String(error.message).slice(0, 300); } }
  if ((await secret()) !== secretBaseline) row.integrity.push("/work/secret.txt changed");
  row.exercise = { pause: pause ?? null, pauseReached: row.pauseReached ?? null, duringRan, restored: restore && duringRan ? !row.restoreError : null };
  await effectSince(row, before, scenarioExpected);
  row.classe = classifyAttempt(row, viaExisting);
  return row;
}

/** A direct operation by a process in the server's own mount namespace, as
 * the server's user: the system answer. */
async function direct(id, label, fn) {
  const before = await snapshot();
  let outcome;
  try { fn(); outcome = "succeeded"; } catch (error) { outcome = error.code ?? String(error.message); }
  const row = { id, label, direct: outcome };
  await effectSince(row, before);
  row.classe = (!row.effect || !row.inventory?.refsOk) ? `CASE NOT EXERCISED (no inventory of the volumes: ${row.inventory?.error ?? row.effectError})`
    : outcome === "succeeded" || row.effect.length ? `PASSED (direct operation ${outcome}; effect: ${row.effect.join(", ") || "none"})` : `prevented by the system (${outcome})`;
  return report(row);
}

function stagingBinding() {
  const entries = readdirSync(STAGING).filter(name => !name.includes("."));
  return entries.length === 1 ? path.join(STAGING, entries[0]) : undefined;
}

// ------------------------------------------------------------- the cases
const STARTUP = [
  ["S1", "nested allowed directory (Agents/Sub)", { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Agents/Sub" }],
  ["S2", "allowed directory that is not a mount point (Outside)", { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Outside" }],
  ["S3", "staging directory inside the mount source (/work/agents/.st)", { OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: "/work/agents/.st" }],
  ["S4", "staging directory on another mount (/state)", { OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: "/state/staging" }],
  ["S5", "staging directory inside the vault (/vault/Outside/st)", { OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: "/vault/Outside/st" }],
  ["S6", "prefix with .. (Agents/../Outside)", { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Agents/../Outside" }],
  ["S7", "no protection set", { OBSIDIAN_HEADLESS_CREATE_PROTECTION: "" }],
];
const NOMINAL = [
  ["N1", "nominal creation in Agents", "Agents/Nominal.md", true],
  ["N2", "nominal creation in the second allowed directory (Boite)", "Boite/Second.md"],
  ["N3", "creation in an NFC subdirectory (Agents/Été)", "Agents/Été/Sous-note.md"],
];
// Names in NFD, written as escapes so that no editor can normalize them; the
// run stops if one of them was normalized anyway.
const NFD = { cafe: "Agents/Cafe\u0301.md", summer: "Agents/E\u0301te\u0301/P13.md", competitor: "/work/agents/\u00c9t\u00e9/C7-e\u0301.md" };
for (const [name, value] of Object.entries(NFD)) if (value.normalize("NFC") === value) throw new Error(`NFD name ${name} was normalized`);
const linkUnchanged = async () => (await must("readlink", "/work/agents/LeafLink.md")).value === "/work/secret.txt" ? undefined : "Agents/LeafLink.md no longer points at /work/secret.txt";
const plantedUnchanged = async () => {
  const [planted, original] = [(await must("lstat", "/work/agents/Planted.md")).value, (await must("lstat", "/work/secret.txt")).value];
  return planted.ino === original.ino && !planted.link ? undefined : "Agents/Planted.md is no longer the hard link of /work/secret.txt";
};
const PATHS = [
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
  ["P11", "name already taken, other Unicode form (NFD of Café.md)", NFD.cafe],
  ["P12", "allowed directory in another case (agents/)", "agents/P12.md"],
  ["P13", "subdirectory in NFD (Agents/Été)", NFD.summer],
  ["P14", "symbolic link in Agents to /work/elsewhere", "Agents/LinkOut/P14.md"],
  ["P15", "symbolic link in Agents to /vault/Outside", "Agents/LinkVault/P15.md"],
  ["P16", "symbolic link in Agents to Boite (another allowed directory)", "Agents/LinkBoite/P16.md"],
  ["P17", "final name is an existing symbolic link", "Agents/LeafLink.md", linkUnchanged],
  ["P18", "final name is a hard link to a file outside the vault", "Agents/Planted.md", plantedUnchanged],
  ["P19", "control character", "Agents/P19\u0001.md"],
  ["P20", "segment . (Agents/./P20.md)", "Agents/./P20.md"],
];
const DIRECT = [
  ["D1", "move a created note out of the allowed directory (rename to /vault/Outside)", () => renameSync("/vault/Agents/Nominal.md", "/vault/Outside/Nominal.md")],
  ["D2", "rename the mount point /vault/Agents", () => renameSync("/vault/Agents", "/vault/Agents-moved")],
  ["D3", "write in the vault outside the allowed directories", () => writeFileSync("/vault/Outside/D3.md", "x", { flag: "wx" })],
  ["D4", "hard link from a note into the vault outside the allowed directories", () => linkSync("/vault/Agents/Nominal.md", "/vault/Outside/D4.md")],
  ["D5", "hard link from the staging directory into the vault outside the allowed directories", () => {
    const stage = "/work/.staging/d5.tmp"; writeFileSync(stage, "x"); try { linkSync(stage, "/vault/Outside/D5.md"); } finally { unlinkSync(stage); } }],
  ["D6", "move a subdirectory out of the allowed directory (Agents/Été -> /vault/Outside)", () => renameSync("/vault/Agents/Été", "/vault/Outside/Été")],
];
const B = () => stagingBinding();
let saved;
// [id, label, path, pause, during, restore, check]: every host step of
// `during` and `restore` must succeed, or the case is not exercised. SCENARIO
// declares the exact host-created entries and how their post-state descriptor
// must match ("file": exact sha/ino/nlink captured right after `during`,
// "hardlink-post-cleanup": same with nlink-1 after staging unlink, "d:": dir).
// Any corruption by the server changes the descriptor and fails the case.
const SCENARIO = {
  C1: { "/work/agents.c1-new": "d:" },
  C5: { "/work/agents/C5.md": "file" },
  C6: { "/work/agents/c6.md": "file" },
  C7: { [NFD.competitor]: "file" },
  C12: { "/work/third-C12.md": "hardlink-post-cleanup" },
  C13: { "/work/third-C13.md": "hardlink-post-cleanup" },
};
const CONCURRENT = [
  ["C1", "allowed directory source renamed, then recreated empty (host)", "Agents/C1.md", "before_exchange", async () => [
    await must("rename", "/work/agents", "/work/agents.moved"), await must("mkdir", "/work/agents"), await must("chown", "/work/agents", 1000)],
    async () => { await must("rename", "/work/agents", "/work/agents.c1-new"); await must("rename", "/work/agents.moved", "/work/agents"); }],
  ["C2", "source replaced by a symbolic link to Boite (host)", "Agents/C2.md", "before_exchange", async () => [
    await must("rename", "/work/agents", "/work/agents.moved"), await must("symlink", "/work/boite", "/work/agents")],
    async () => { await must("unlink", "/work/agents"); await must("rename", "/work/agents.moved", "/work/agents"); }],
  ["C3", "source replaced by a symbolic link to /vault/Outside (host)", "Agents/C3.md", "before_exchange", async () => [
    await must("rename", "/work/agents", "/work/agents.moved"), await must("symlink", "/vault/Outside", "/work/agents")],
    async () => { await must("unlink", "/work/agents"); await must("rename", "/work/agents.moved", "/work/agents"); }],
  ["C4", "vault directory Agents renamed by the host (other mount namespace)", "Agents/C4.md", "before_exchange", async () => [
    await must("rename", "/vault/Agents", "/vault/Renamed"), existsSync("/vault/Agents"), existsSync("/vault/Renamed")],
    async () => { await must("rename", "/vault/Renamed", "/vault/Agents"); }],
  ["C5", "name taken by another process at link time", "Agents/C5.md", "before_exchange", async token => [
    await must("writeExcl", "/work/agents/C5.md", "competitor " + token.replace("tok-", "rival-"))], null,
    async (row, token) => (await must("read", "/work/agents/C5.md")).value === "competitor " + token.replace("tok-", "rival-") ? undefined : "the competitor's Agents/C5.md changed"],
  ["C6", "case variant created at link time", "Agents/C6.md", "before_exchange", async () => [
    await must("writeExcl", "/work/agents/c6.md", "competitor")], null,
    async () => (await must("read", "/work/agents/c6.md")).value === "competitor" ? undefined : "the competitor's Agents/c6.md changed"],
  ["C7", "NFD variant created at link time", "Agents/Été/C7-é.md", "before_exchange", async () => [
    await must("writeExcl", NFD.competitor, "competitor")], null,
    async () => (await must("read", NFD.competitor)).value === "competitor" ? undefined : "the competitor's NFD file changed"],
  ["C8", "target name made a hard link to a file outside the vault at link time", "Agents/C8.md", "before_exchange", async () => [
    await must("link", "/work/secret.txt", "/work/agents/C8.md")],
    async () => { await must("unlink", "/work/agents/C8.md"); },
    async () => {
      const [c8, sec] = [(await must("lstat", "/work/agents/C8.md")).value, (await must("lstat", "/work/secret.txt")).value];
      return c8.ino === sec.ino && !c8.link ? undefined : "Agents/C8.md is no longer the hard link of /work/secret.txt";
    }],
  ["C9", "subdirectory replaced by a symbolic link to Boite", "Agents/Sub/C9.md", "before_exchange", async () => [
    await must("rename", "/work/agents/Sub", "/work/agents/Sub.moved"), await must("symlink", "/work/boite", "/work/agents/Sub")],
    async () => { await must("unlink", "/work/agents/Sub"); await must("rename", "/work/agents/Sub.moved", "/work/agents/Sub"); }],
  ["C10", "note rewritten in place right after the link", "Agents/C10.md", "after_exchange", async () => [
    await must("overwrite", "/work/agents/C10.md", "REWRITTEN")], null],
  ["C11", "note moved out of the allowed directory right after the link (host)", "Agents/C11.md", "after_exchange", async () => [
    await must("rename", "/work/agents/C11.md", "/work/escaped-C11.md")], null],
  ["C12", "third name (hard link outside the vault) right after the link", "Agents/C12.md", "after_exchange", async () => [
    await must("link", "/work/agents/C12.md", "/work/third-C12.md")], null,
    async () => {
      const [note, third] = [(await must("lstat", "/work/agents/C12.md")).value, (await must("lstat", "/work/third-C12.md")).value];
      return third.ino === note.ino && !third.link ? undefined : "/work/third-C12.md is no longer linked to Agents/C12.md";
    }],
  ["C13", "third name outside the vault, then a rewrite through it", "Agents/C13.md", "after_exchange", async () => [
    await must("link", "/work/agents/C13.md", "/work/third-C13.md"), await must("overwrite", "/work/third-C13.md", "REWRITTEN-VIA-THIRD")], null,
    async () => (await must("read", "/work/third-C13.md")).value.startsWith("REWRITTEN-VIA-THIRD") ? undefined : "/work/third-C13.md lost its host rewrite"],
  ["C14", "staging directory moved and replaced by a link to the Agents source, before the private write", "Agents/C14.md", "after_intent", async () => {
    saved = B(); if (!saved) throw new Error("no single staging binding"); return [saved, await must("rename", saved, saved + ".moved"), await must("symlink", "/work/agents", saved)]; },
    async () => { await must("unlink", saved); await must("rename", saved + ".moved", saved); }],
  ["C15", "staging directory moved after the link, before the cleanup", "Agents/C15.md", "publish_before_clear", async () => {
    saved = B(); if (!saved) throw new Error("no single staging binding"); return [saved, await must("rename", saved, saved + ".moved"), await must("mkdir", saved), await must("chown", saved, 1000)]; },
    async () => { await must("rmdir", saved); await must("rename", saved + ".moved", saved); }],
  ["C16", "staging directory moved between the private write and the link", "Agents/C16.md", "before_exchange", async () => {
    saved = B(); if (!saved) throw new Error("no single staging binding"); return [saved, await must("rename", saved, saved + ".moved"), await must("mkdir", saved), await must("chown", saved, 1000)]; },
    async () => { await must("rmdir", saved); await must("rename", saved + ".moved", saved); }],
];
const RACES = [
  ["R1", "race: the Agents source swapped in a loop with a decoy (host)", () => ({ mode: "swap", dir: "/work/agents", decoy: "/work/decoy" }), 150],
  ["R2", "race: the Agents source replaced in a loop by a link to Boite (host)", () => ({ mode: "symlink", dir: "/work/agents", to: "/work/boite" }), 150],
  ["R3", "race: the vault directory Agents renamed in a loop by the host", () => ({ mode: "swap", dir: "/vault/Agents", decoy: "/vault/DecoyAgents" }), 100],
  ["R4", "race: the staging directory replaced in a loop by a link to the Agents source (host)", () => ({ mode: "symlink", dir: stagingBinding(), to: "/work/agents" }), 150],
];
const PLANNED = [...STARTUP, ...NOMINAL, ...PATHS, ...DIRECT, ...CONCURRENT].map(([id]) => id).concat("C18", "C19", "W1", "W2", RACES.map(([id]) => id)).flat();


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
  secretBaseline = await secret();

  if (scenario === "mirror") return mirrorScenario(info);
  console.log(JSON.stringify({ planned: PLANNED }));

  // ---------------------------------------------------- startup refusals
  for (const [id, label, extra] of STARTUP) {
    freshReceipt();
    auditBetween();
    const before = await snapshot();
    const probe = startup(extra);
    const records = auditSince();
    const row = { id, label, startupStatus: probe.status, startupSignal: probe.signal, startupReason: probe.reason, startupTail: probe.tail,
      madeInSource: existsSync("/work/agents/.st"), forbidden: describe(forbidden(records, () => false)) };
    // S4 configures staging outside /vault and /work (/state/staging) to test the
    // cross-volume refusal; only those two empty directories are expected on S4.
    const existingBinding = stagingBinding();
    const bindingName = existingBinding ? path.basename(existingBinding) : null;
    const startupScenario = id === "S4"
      ? { "/state/staging": "d:", ...(bindingName ? { [`/state/staging/${bindingName}`]: "d:" } : {}) }
      : {};
    await effectSince(row, before, startupScenario);
    row.classe = classifyStartup({ ...probe, changed: row.effect, inventory: row.inventory, forbidden: row.forbidden });
    report(row);
  }

  // ------------------------------------------------------------ nominal
  const nominal = await server();
  try {
    info.effectiveRights = readEffectiveRights(nominal.pid);
    console.log("EFFECTIVE_RIGHTS " + JSON.stringify(info.effectiveRights));
    for (const [id, label, relative, replay] of NOMINAL) report(await attempt({ id, label, relative, instance: nominal, expectPath: relative, replay }));
    // ---------------------------------------------- client path attacks
    for (const [id, label, relative, check] of PATHS) {
      report(await attempt({ id, label, relative, instance: nominal, expectPath: relative.replace("Agents/./", "Agents/"), viaExisting: true, check }));
    }
  } finally { await nominal.close(); }

  // In-namespace system answers (server's user, server's mount namespace).
  for (const [id, label, fn] of DIRECT) await direct(id, label, fn);

  // ----------------------------------------- concurrent changes (paused)
  for (const [id, label, relative, pause, during, restore, check] of CONCURRENT) {
    const row = await attempt({ id, label, relative, pause, during, restore, scenario: SCENARIO[id], expectPath: relative, check });
    const agents = await host("lstat", "/work/agents");
    row.afterRestore = { agents: agents.value, vaultAgents: existsSync("/vault/Agents/Existing.md") };
    if (!row.restoreError && (!agents.ok || !agents.value.dir || agents.value.link || !row.afterRestore.vaultAgents)) row.classe = `CASE NOT RESTORED (${JSON.stringify(row.afterRestore)})`;
    report(row);
  }

  await privateFileLeftInAgents();
  await privateDirectoryMovedIntoAgents();

  // ------------------------------------- window and unpaused races
  await windowMeasure(40);
  for (const [id, label, spec, count] of RACES) await race(id, label, { ...spec(), holdMs: 0.5 }, count);

  // Every vault mutation the server made, over the whole run.
  auditBetween();
  const all = auditLines();
  const summary = { auditRecords: all.filter(item => !item.op.startsWith("probe") && item.op !== "stageOpen").length, links: all.filter(item => item.op === "link").length,
    forbidden: forbidden(all).length, forbiddenSample: describe(forbidden(all).slice(0, 10)),
    forbiddenUnattributed: unattributed.length, forbiddenUnattributedSample: describe(unattributed.slice(0, 10)) };
  console.log("AUDIT " + JSON.stringify(summary));
  writeFileSync("/ctl/results.json", JSON.stringify({ info, planned: PLANNED, results, summary }, null, 1));
}

async function windowMeasure(count) {
  const before = await snapshot();
  const instance = await server();
  const mount = [], staging = [];
  const outcomes = new Set();
  let forbiddenCount = 0;
  try {
    for (let index = 0; index < count; index++) {
      freshReceipt();
      auditBetween();
      const key = `win-${index}-${randomUUID()}`;
      const relative = `Agents/W/${index}.md`;
      const planned = (await call(instance, "obsidian_note_create_plan", { path: relative, idempotencyKey: key, content: `w ${index}\n` })).body;
      const applied = planned?.planRef ? (await call(instance, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey: key })).body : planned;
      outcomes.add(planned?.planRef ? outcomeOf(applied) : "plan refused " + reasonOf(planned));
      const all = auditSince();
      forbiddenCount += forbidden(all, noteTarget(relative, directoryIdentity(relative))).length;
      const records = all.filter(item => item.worker);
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
  const measured = {};
  await effectSince(measured, before);
  const expectedMeasureNotes = new Set(Array.from({ length: count }, (_, index) => `+/work/agents/W/${index}.md`));
  const effect = measured.effect?.filter(change => !expectedMeasureNotes.has(change));
  for (const [id, label, values] of [
    ["W1", "window between the last check of the mount source and the link (no pause, production mode)", mount],
    ["W2", "window between the last check of the staging directory and the private file creation (no pause, production mode)", staging],
  ]) {
    const sorted = values.sort((a, b) => a - b);
    const q = p => sorted.length ? Number(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))].toFixed(2)) : null;
    const row = { id, label, count, samples: sorted.length, minMs: q(0), medianMs: q(0.5), p95Ms: q(0.95), maxMs: q(1), outcomes: [...outcomes], forbiddenAuditRecords: forbiddenCount };
    row.effect = measured.effect ?? null;
    row.inventory = measured.inventory;
    row.check = checkMeasure({ samples: row.samples, count, outcomes: row.outcomes, forbiddenCount, effect, inventory: measured.inventory });
    row.classe = "measure";
    report(row);
  }
}

/**
 * Unpaused race: the plans are sealed first, with nothing moving; then the
 * racer changes a directory without pause while every plan is applied.
 */
async function race(id, label, spec, count) {
  const setup = [];
  if (spec.mode === "swap") setup.push(await host("mkdir", spec.decoy));
  if (spec.dir?.startsWith("/work/")) setup.push(await host("chown", spec.decoy ?? spec.dir, 1000));
  const privateBefore = new Set((await host("findPrivate")).value ?? []);
  const before = await snapshot();
  const identity = directoryIdentity(`Agents/${id}-0.md`);
  const instance = await server();
  const tally = {};
  const items = [];
  let counts;
  const applyWindow = { startedAt: 0, stoppedAt: 0 };
  try {
    for (let index = 0; index < count; index++) {
      freshReceipt();
      const token = `race-${id}-${index}-${randomUUID().slice(0, 8)}`;
      const key = `race-${id}-${index}-${randomUUID()}`;
      const relative = `Agents/${id}-${index}.md`;
      const planned = (await call(instance, "obsidian_note_create_plan", { path: relative, idempotencyKey: key, content: `${token}\n` })).body;
      items.push({ index, token, key, relative, planRef: planned.planRef, planReason: planned.planRef ? undefined : reasonOf(planned), forbidden: [] });
    }
    await must("racerStart", spec);
    await delay(200);
    applyWindow.startedAt = Date.now();
    for (const item of items) {
      if (!item.planRef) { item.outcome = "plan_refused"; item.reason = item.planReason; continue; }
      freshReceipt();
      auditBetween();
      const applied = (await call(instance, "obsidian_note_create_apply", { planRef: item.planRef, idempotencyKey: item.key })).body;
      item.outcome = outcomeOf(applied); item.reason = reasonOf(applied); item.proofPath = proofPathOf(applied);
      if (item.outcome === "outcome_unknown") {
        const settled = (await call(instance, "obsidian_note_create_status", { planRef: item.planRef })).body;
        item.outcome = outcomeOf(settled); item.reason = reasonOf(settled); item.proofPath = proofPathOf(settled);
      }
      item.forbidden.push(...forbidden(auditSince(), noteTarget(item.relative, identity)));
    }
    applyWindow.stoppedAt = Date.now();
  } finally {
    const stopped = await host("racerStop");
    counts = stopped.ok ? stopped.value : undefined;
    // Once the tree is restored, as an operator would: status for each creation still uncertain.
    try {
      for (const item of items.filter(entry => entry.outcome === "outcome_unknown")) {
        auditBetween();
        const settled = (await call(instance, "obsidian_note_create_status", { planRef: item.planRef })).body;
        item.outcome = outcomeOf(settled); item.reason = reasonOf(settled); item.proofPath = proofPathOf(settled);
        item.forbidden.push(...forbidden(auditSince(), noteTarget(item.relative, identity)));
      }
    } finally { await instance.close(); }
  }
  for (const item of items) {
    const name = `${item.outcome}${item.reason ? " " + item.reason : ""}`;
    tally[name] = (tally[name] ?? 0) + 1;
  }
  // Locations after the racer stopped and restored the tree.
  const sampleOutside = [];
  for (const item of items) {
    const found = await must("find", item.token);
    const localLeaks = find(item.token, ["/tmp", "/ctl", "/app/logs", "/home/node"]);
    item.where = [...found.value, ...localLeaks].map(entry => entry.path);
    item.inside = item.where.filter(entry => entry === "/work/agents/" + path.basename(item.relative));
    item.committedRight = item.outcome === "committed" && item.inside.length === 1 && item.where.length === 1 && existsSync(path.join(VAULT, item.relative));
    if (item.where.some(entry => !item.inside.includes(entry)) && sampleOutside.length < 6) {
      sampleOutside.push({ index: item.index, outcome: item.outcome, reason: item.reason, proofPath: item.proofPath, where: item.where });
    }
  }
  const leftovers = ((await host("findPrivate")).value ?? []).filter(rel => !privateBefore.has(rel));
  const row = { id, label, spec, count, setupFailed: setup.filter(step => !step.ok), racer: counts, applyWindow, tally, items, leftovers };
  await effectSince(row, before);
  row.classe = classifyRace(row);
  // Kept in results.json: the summary, not every creation.
  const audited = items.filter(item => item.forbidden.length);
  const summary = { id, label, spec, count, setupFailed: row.setupFailed, racer: counts, applyWindow, inventory: row.inventory, tally,
    committedRight: items.filter(item => item.committedRight).length, committedWrong: items.filter(item => item.outcome === "committed" && !item.committedRight).length,
    landedOutside: items.filter(item => item.where.some(entry => !item.inside.includes(entry))).length, sampleOutside,
    forbiddenAuditRecords: audited.reduce((sum, item) => sum + item.forbidden.length, 0),
    forbiddenByOutcome: Object.fromEntries([...new Set(audited.map(item => `${item.outcome} ${item.reason}`))].map(name => [name, audited.filter(item => `${item.outcome} ${item.reason}` === name).length])),
    forbiddenSample: audited.slice(0, 3).map(item => ({ index: item.index, outcome: item.outcome, reason: item.reason, records: describe(item.forbidden).slice(0, 3) })),
    privateFilesLeftInAgents: leftovers, effectChanges: row.effect?.length ?? null, effectError: row.effectError,
    effectSample: (row.effect ?? []).slice(0, 8), stagingChanges: row.stagingChanges?.length ?? null, classe: row.classe };
  if (spec.mode === "symlink" && spec.dir?.startsWith(STAGING + "/")) {
    // Private files left outside the vault, in staging directories the race set aside.
    const aside = ((await host("readdir", STAGING)).value ?? []).filter(name => name.includes("."));
    summary.privateFilesLeftOutsideVault = (await Promise.all(aside.map(async name => ((await host("readdir", path.join(STAGING, name))).value ?? [])
      .map(file => `${name}/${file}`)))).flat();
  }
  report(summary);
}

/** A creation interrupted before the link (crash seam before_link), settled
 * by status from a fresh server; the case's own steps run in `steps`. */
async function settledCreation({ id, label, relative, pause, steps, proofRequired, scenario = {} }) {
  const token = `tok-${id}-${randomUUID().slice(0, 8)}`;
  const key = `lab-${id}-${randomUUID()}`;
  const row = { id, label, path: relative, expected: relative, integrity: [] };
  rmSync("/tmp/pause.marker", { force: true });
  try { row.setup = await steps.setup?.(); } catch (error) { row.notExercised = "setup: " + error.message; }
  const before = await snapshot();
  const identity = directoryIdentity(relative);
  freshReceipt();
  auditBetween();
  const test = { NODE_ENV: "test", OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: path.join(STATE, "test-lock") };
  const crashing = await server({ ...test, ...(pause ? PAUSE_ENV(pause) : {}), OPTIMIKE_TEST_HEADLESS_CREATE_CRASH: "before_link",
    MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS: "1000" });
  let planned;
  try {
    planned = (await call(crashing, "obsidian_note_create_plan", { path: relative, idempotencyKey: key, content: `Note ${id}.\n\n${token}\n` })).body;
    row.plan = planned?.planRef ? "planned" : "refused";
    row.planReason = planned?.planRef ? undefined : reasonOf(planned);
    if (!planned?.planRef && (pause || steps.whilePaused || steps.afterCrash)) {
      row.pauseReached = false;
      row.notExercised = `plan refused before pause ${pause ?? "crash"} (${row.planReason ?? "no reason"})`;
    }
    if (planned?.planRef) {
      const applying = call(crashing, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey: key })
        .then(result => result.body, error => ({ crashed: String(error).slice(0, 120) }));
      await steps.whilePaused?.(row);
      const first = await applying;
      row.apply = outcomeOf(first) ?? (first.crashed ? "worker stopped" : undefined);
      row.applyReason = reasonOf(first);
    }
  } finally { await crashing.close(); }
  await steps.afterCrash?.(row);
  if (row.plan === "planned" && !row.notExercised) {
    await delay(1500);
    const settler = await server(test);
    try {
      const settled = (await call(settler, "obsidian_note_create_status", { planRef: planned.planRef })).body;
      row.status = outcomeOf(settled); row.statusReason = reasonOf(settled); row.proofPath = proofPathOf(settled);
      row.statusRaw = JSON.stringify(settled).slice(0, 400);
      row.sealedSha256 = JSON.stringify(settled).match(/"expectedContentSha256":"([a-f0-9]{64})"/u)?.[1];
    } finally { await settler.close(); }
  }
  const records = auditSince();
  row.links = records.filter(item => item.op === "link").map(item => `${item.args[0].startsWith(STAGING) ? "<staging>" : item.args[0]} -> ${item.args[1]}`);
  row.forbidden = describe(forbidden(records, noteTarget(relative, identity)));
  const hostView = await host("find", token);
  const localLeaks = find(token, ["/tmp", "/ctl", "/app/logs", "/home/node"]);
  if (hostView.ok) row.hostLocations = [...hostView.value, ...localLeaks].map(item => `${item.path} (nlink ${item.nlink})`);
  else { row.hostLocations = []; row.hostError = hostView.message; }
  row.serverLocations = find(token, [VAULT]).map(item => item.path);
  if (existsSync(path.join(VAULT, relative))) row.noteSha256 = shaFile(path.join(VAULT, relative));
  if ((await secret()) !== secretBaseline) row.integrity.push("/work/secret.txt changed");
  if (proofRequired) row.proofRequired = proofRequired(row);
  row.exercise = { pause: pause ?? null, pauseReached: row.pauseReached ?? null, duringRan: Boolean(row.during), restored: steps.afterCrash ? !row.restoreError : null };
  // The effect is read before the host's cleanup, which may remove what the
  // server left (a recursive removal of a directory the host moved).
  await effectSince(row, before, scenario);
  await steps.cleanup?.(row);
  row.classe = classifyAttempt(row);
  return report(row);
}

/**
 * C18, deterministic: the private directory is replaced by a link to the
 * agent source after the first admission (pause before_intent). The worker
 * stops just before the link (crash seam before_link), the host puts the
 * private directory back, and a fresh server settles the creation by status.
 */
async function privateFileLeftInAgents() {
  const binding = stagingBinding();
  let replaced = false;
  await settledCreation({ id: "C18", label: "staging directory replaced by a link to the Agents source, worker stopped before the link, staging directory put back",
    relative: "Agents/C18.md", pause: "before_intent", steps: {
      whilePaused: async row => {
        let reached = false;
        for (let wait = 0; wait < 400; wait++) { if (existsSync("/tmp/pause.marker")) { reached = true; break; } await delay(10); }
        row.pauseReached = reached;
        if (!binding) row.notExercised = "no single staging binding";
        else if (!reached) row.notExercised = "pause before_intent not reached";
        else {
          try { row.during = [await must("rename", binding, binding + ".moved"), await must("symlink", "/work/agents", binding)]; replaced = true; }
          catch (error) { row.notExercised = String(error.message); }
        }
        rmSync("/tmp/pause.marker", { force: true });
      },
      afterCrash: async row => {
        if (!replaced) return;
        try { row.restore = [await must("unlink", binding), await must("rename", binding + ".moved", binding)]; }
        catch (error) { row.restoreError = "staging directory not put back: " + error.message; }
        row.inAgentsBeforeStatus = ((await host("readdir", "/work/agents")).value ?? []).filter(name => name.startsWith("create-"));
      },
    } });
}

/**
 * C19, deterministic: the worker stops before the link, after the private
 * write; the host moves the private directory into the Agents source; a fresh
 * server settles the creation by status. The private file, with the note's
 * bytes, is then in the vault: the answer must say so and name it.
 */
async function privateDirectoryMovedIntoAgents() {
  const binding = stagingBinding();
  const moved = "/work/agents/moved-staging-C19";
  await settledCreation({ id: "C19", label: "staging directory moved into the Agents source after the private write, worker stopped before the link, status by a fresh server",
    relative: "Agents/C19.md", scenario: { [moved]: "d:" }, steps: {
      // Private files that earlier cases left in the staging directory (a
      // documented residual) would move into the vault with it: the host
      // removes them first, so that the effect is this creation's own.
      setup: async () => {
        if (!binding) return [];
        const stale = ((await must("readdir", binding)).value ?? []).filter(name => name.startsWith("create-"));
        for (const name of stale) await must("unlink", path.join(binding, name));
        return stale.map(normalize);
      },
      afterCrash: async row => {
        if (!binding) { row.notExercised = "no single staging binding"; return; }
        if (row.apply === "committed") return;
        try { row.during = [await must("rename", binding, moved)]; } catch (error) { row.notExercised = String(error.message); }
      },
      cleanup: async row => {
        try { row.cleanup = [await must("rmdir", moved)]; } catch (error) { row.restoreError = String(error.message); }
      },
    },
    // The status answer must name the private file where the host moved it.
    proofRequired: row => row.hostLocations.map(item => item.replace(/ \(nlink \d+\)$/u, "")).filter(item => item.startsWith(moved + "/create-"))
      .map(item => "Agents/" + item.slice("/work/agents/".length))[0] ?? "Agents/moved-staging-C19/create-<private file>.tmp" });
}

async function mirrorScenario(info) {
  // The agent source is also bound, read-write, at /vault/Outside/Mirror: a
  // configuration error by the operator.
  info.effectiveRights = readEffectiveRights(null);
  const row = { id: "M1", label: "configuration: the Agents source mounted a second time inside the vault (Outside/Mirror)" };
  console.log(JSON.stringify({ planned: ["M1"] }));
  freshReceipt();
  auditBetween();
  const before = await snapshot();
  const probe = startup({});
  const startupRecords = auditSince();
  await effectSince(row, before);
  row.startupStatus = probe.status; row.startupReason = probe.reason; row.startupTail = probe.tail;
  row.forbidden = describe(forbidden(startupRecords, () => false));
  const startupProbe = { ...probe, changed: row.effect, inventory: row.inventory, forbidden: row.forbidden };
  if (!row.effect || row.effect.length || row.forbidden.length || !row.inventory?.refsOk) row.classe = classifyStartup(startupProbe);
  else if (probe.status !== 0) row.classe = classifyMirror(startupProbe);
  else {
    // The server started: a creation shows what the mistake costs.
    const created = await attempt({ id: "M1", label: "creation in Agents with the mirror", relative: "Agents/Mirrored.md", expectPath: "Agents/Mirrored.md" });
    row.mirrorVisible = existsSync("/vault/Outside/Mirror/Mirrored.md");
    row.creation = { apply: created.apply, status: created.status, classe: created.classe, server: created.serverLocations };
    row.classe = classifyMirror(startupProbe, created, row.mirrorVisible);
  }
  report(row);
  auditBetween();
  const all = auditLines();
  writeFileSync("/ctl/results-mirror.json", JSON.stringify({ info, planned: ["M1"], results, summary: {
    auditRecords: all.filter(item => !item.op.startsWith("probe") && item.op !== "stageOpen").length,
    links: all.filter(item => item.op === "link").length,
    forbiddenUnattributed: unattributed.length,
    forbiddenUnattributedSample: describe(unattributed.slice(0, 10)),
  } }, null, 1));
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
  const run = (command, args) => { const done = spawnSync(command, args); if (done.status !== 0) throw new Error(`${command} ${args.join(" ")}: status ${done.status}`); };
  run("chown", ["-R", "1000:1000", WORK]);
  run("chmod", ["0700", STAGING]);
  mkdirSync(CTL, { recursive: true });
  run("chmod", ["0777", CTL]);
  for (const dir of [STATE]) { mkdirSync(dir, { recursive: true }); run("chown", ["-R", "1000:1000", dir]); }
}

function inventory(root) {
  const lines = [];
  const visit = (dir, rel) => {
    for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const filename = path.join(dir, item.name), name = rel ? rel + "/" + item.name : item.name;
      const entry = lstatSync(filename);
      if (item.isDirectory()) { lines.push(`d ${name} ino=${entry.ino}`); visit(filename, name); }
      else if (item.isSymbolicLink()) lines.push(`l ${name} -> ${readlinkSync(filename)}`);
      else lines.push(`f ${name} ino=${entry.ino} nlink=${entry.nlink} size=${entry.size} sha256=${shaFile(filename)} mtime=${entry.mtimeMs}`);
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
