// Reusable Node --import preload and evaluator for auditing filesystem mutations
// against a synthetic vault.
//
// Activation (when loaded via `--import` or `NODE_OPTIONS=--import=...`):
//   OBSIDIAN_VAULT_FS_AUDIT_LOG=<path to JSONL log file>
//
// Optional cross-volume boundary shim (inert unless set; used only when a host
// has no second volume configured for the cross-volume witness):
//   OBSIDIAN_VAULT_FS_AUDIT_FAKE_XDEV_DIR=<directory to emulate distinct st_dev + EXDEV>
//
// Because `headlessWriteAuthority` forks worker processes with `execArgv: []`,
// pass this preload through `NODE_OPTIONS=--import=<file-url>` so both the
// server process and its forked workers inherit it.

import module, { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const rawFs = require("node:fs");
const rawFsp = require("node:fs/promises");

const INSTALL_KEY = Symbol.for("optimike.vaultFsAudit.installed");

// Snapshot raw functions BEFORE any patching so the audit logger never recurses.
const raw = {
  appendFileSync: rawFs.appendFileSync.bind(rawFs),
  readFileSync: rawFs.readFileSync.bind(rawFs),
  realpathSync: rawFs.realpathSync,
  lstatSync: rawFs.lstatSync.bind(rawFs),
  statSync: rawFs.statSync.bind(rawFs),
  openSync: rawFs.openSync.bind(rawFs),
  closeSync: rawFs.closeSync.bind(rawFs),
  fspOpen: rawFsp.open.bind(rawFsp),
  constants: rawFs.constants,
};

function stripWinLongPrefix(value) {
  if (process.platform !== "win32" || typeof value !== "string") return value;
  if (value.startsWith("\\\\?\\UNC\\")) return "\\\\" + value.slice(8);
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

function normalizePathLike(input) {
  if (input == null) return null;
  if (typeof input === "number") return null;
  if (typeof input === "object" && typeof input.fd === "number") return null;
  let str;
  if (input instanceof URL) {
    if (input.protocol !== "file:") return null;
    str = fileURLToPath(input);
  } else if (Buffer.isBuffer(input)) {
    str = input.toString("utf8");
  } else if (typeof input === "string") {
    if (input.startsWith("file://")) {
      try {
        str = fileURLToPath(input);
      } catch {
        str = input;
      }
    } else {
      str = input;
    }
  } else {
    return null;
  }
  const cleaned = stripWinLongPrefix(str);
  return path.resolve(cleaned);
}

function resolvePhysical(target) {
  const abs = path.resolve(stripWinLongPrefix(target));
  try {
    return stripWinLongPrefix(raw.realpathSync.native(abs));
  } catch (error) {
    const code = error?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return abs;
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(resolvePhysical(parent), path.basename(abs));
  }
}

function normalizeForCompare(p) {
  const cleaned = stripWinLongPrefix(path.resolve(p));
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function relativeInside(rootPath, candidatePath) {
  if (!rootPath || !candidatePath) return null;
  const rootNorm = normalizeForCompare(rootPath);
  const candNorm = normalizeForCompare(candidatePath);
  if (candNorm === rootNorm) return "";
  const rel = path.relative(rootNorm, candNorm);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    return null;
  }
  // Preserve original casing for vault-relative segment inspection on POSIX,
  // while keeping `/` separators everywhere.
  const rawRel = path.relative(path.resolve(stripWinLongPrefix(rootPath)), path.resolve(stripWinLongPrefix(candidatePath)));
  return rawRel.split(path.sep).join("/");
}

function isWriteOpenFlags(flags) {
  if (flags === undefined || flags === null) return false;
  if (typeof flags === "string") {
    return /[wax+]/iu.test(flags);
  }
  if (typeof flags === "number") {
    const c = raw.constants;
    const writeMask = (c.O_WRONLY || 0) | (c.O_RDWR || 0) | (c.O_CREAT || 0) | (c.O_TRUNC || 0) | (c.O_APPEND || 0);
    return (flags & writeMask) !== 0;
  }
  return false;
}

function openFlagsFromArgs(args) {
  // fs.open(path[, flags[, mode]], cb) / fs.openSync(path[, flags[, mode]]) / fsp.open(path[, flags[, mode]])
  if (typeof args[1] === "string" || typeof args[1] === "number") return args[1];
  return "r";
}

function inspectPath(candidate) {
  const logical = normalizePathLike(candidate);
  if (!logical) return null;
  return {
    logical,
    physical: resolvePhysical(logical),
  };
}

function normalizePrefix(prefix) {
  return String(prefix)
    .trim()
    .replace(/\\/gu, "/")
    .replace(/^\.\//u, "")
    .replace(/^\/+|\/+$/gu, "")
    .normalize("NFC");
}

function isRelativeWithinPrefix(relative, prefix) {
  if (!relative || !prefix) return false;
  const relNorm = relative.normalize("NFC");
  const prefNorm = normalizePrefix(prefix);
  if (process.platform === "win32") {
    return relNorm.toLowerCase().startsWith(prefNorm.toLowerCase() + "/");
  }
  return relNorm.startsWith(prefNorm + "/");
}

function isRelativeExactOrWithinPrefix(relative, prefix) {
  if (!relative || !prefix) return false;
  const relNorm = relative.normalize("NFC");
  const prefNorm = normalizePrefix(prefix);
  if (process.platform === "win32") {
    const r = relNorm.toLowerCase();
    const p = prefNorm.toLowerCase();
    return r === p || r.startsWith(p + "/");
  }
  return relNorm === prefNorm || relNorm.startsWith(prefNorm + "/");
}

function locateInVault(info, vaultLogical, vaultPhysical) {
  if (!info) return { inVault: false, relative: null };
  const relLogical = relativeInside(vaultLogical, info.logical);
  const relPhysical = relativeInside(vaultPhysical, info.physical);
  if (relLogical !== null || relPhysical !== null) {
    return {
      inVault: true,
      relative: relPhysical ?? relLogical,
      logicalRelative: relLogical,
      physicalRelative: relPhysical,
    };
  }
  return { inVault: false, relative: null, logicalRelative: null, physicalRelative: null };
}

/**
 * Classify a single logged mutating syscall event against the vault policy.
 *
 * Allowed vault mutations:
 *   1. `link(source outside vault, target inside an authorized vault prefix)`
 *   2. Optionally (disabled by default): `mkdir` of an authorized vault prefix or subdirectory
 */
export function classifyVaultFsEvent(event, policy) {
  const vaultLogical = path.resolve(stripWinLongPrefix(policy.vaultRoot));
  const vaultPhysical = resolvePhysical(vaultLogical);
  const allowedPrefixes = (policy.allowedPrefixes ?? []).map(normalizePrefix).filter(Boolean);
  const allowMkdir = Boolean(policy.allowMkdir);

  const primary = locateInVault(event.target, vaultLogical, vaultPhysical);
  const secondary = locateInVault(event.dest, vaultLogical, vaultPhysical);
  const source = locateInVault(event.source, vaultLogical, vaultPhysical);

  if (event.op === "link") {
    const touchesVault = primary.inVault || source.inVault;
    if (!touchesVault) return { touchesVault: false, allowed: true, reason: "outside_vault" };
    if (source.inVault) {
      return {
        touchesVault: true,
        allowed: false,
        reason: "link_source_inside_vault",
      };
    }
    if (primary.inVault) {
      const logicalAllowed = primary.logicalRelative !== null
        && allowedPrefixes.some(prefix => isRelativeWithinPrefix(primary.logicalRelative, prefix));
      const physicalAllowed = primary.physicalRelative !== null
        && allowedPrefixes.some(prefix => isRelativeWithinPrefix(primary.physicalRelative, prefix));
      if (logicalAllowed && physicalAllowed) {
        return {
          touchesVault: true,
          allowed: true,
          reason: "allowed_link_into_authorized_dir",
        };
      }
      return {
        touchesVault: true,
        allowed: false,
        reason: "link_target_outside_authorized_dir",
      };
    }
  }

  if (event.op === "mkdir" && primary.inVault) {
    if (allowMkdir) {
      const logicalAllowed = primary.logicalRelative !== null
        && allowedPrefixes.some(prefix => isRelativeExactOrWithinPrefix(primary.logicalRelative, prefix));
      const physicalAllowed = primary.physicalRelative !== null
        && allowedPrefixes.some(prefix => isRelativeExactOrWithinPrefix(primary.physicalRelative, prefix));
      if (logicalAllowed && physicalAllowed) {
        return { touchesVault: true, allowed: true, reason: "allowed_mkdir_authorized_dir" };
      }
    }
    return { touchesVault: true, allowed: false, reason: "forbidden_vault_mkdir" };
  }

  if (event.op === "rename") {
    if (primary.inVault || secondary.inVault) {
      return { touchesVault: true, allowed: false, reason: "forbidden_vault_rename" };
    }
    return { touchesVault: false, allowed: true, reason: "outside_vault" };
  }

  // For copyFile / cp / symlink, `event.target` is the mutated destination path;
  // reading from a vault source into a private dir is not a vault mutation.
  if (primary.inVault || secondary.inVault) {
    return { touchesVault: true, allowed: false, reason: `forbidden_vault_${event.op}` };
  }

  return { touchesVault: false, allowed: true, reason: "outside_vault" };
}

/** Read a JSONL audit log and classify every recorded filesystem mutation. */
export function evaluateVaultFsAuditLog(logPath, policy) {
  let rawText = "";
  try {
    rawText = raw.readFileSync(logPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { totalEvents: 0, vaultEvents: [], allowedVaultEvents: [], violations: [] };
    }
    throw error;
  }
  const events = rawText
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line));

  const vaultEvents = [];
  const allowedVaultEvents = [];
  const violations = [];

  for (const event of events) {
    const verdict = classifyVaultFsEvent(event, policy);
    if (verdict.touchesVault) {
      const record = { ...event, verdict };
      vaultEvents.push(record);
      if (verdict.allowed) allowedVaultEvents.push(record);
      else violations.push(record);
    }
  }

  return { totalEvents: events.length, vaultEvents, allowedVaultEvents, violations };
}

/** Build a NODE_OPTIONS value with `--import=<file-url>` safe for spaces on Windows & Linux. */
export function appendImportToNodeOptions(existingNodeOptions = "", modulePath = fileURLToPath(import.meta.url)) {
  const importFlag = `--import=${pathToFileURL(path.resolve(modulePath)).href}`;
  const trimmed = String(existingNodeOptions || "").trim();
  if (!trimmed) return importFlag;
  if (trimmed.includes(importFlag)) return trimmed;
  return `${trimmed} ${importFlag}`;
}

export function buildVaultFsAuditEnv(logPath, baseNodeOptions = process.env.NODE_OPTIONS) {
  return {
    NODE_OPTIONS: appendImportToNodeOptions(baseNodeOptions),
    OBSIDIAN_VAULT_FS_AUDIT_LOG: path.resolve(logPath),
  };
}

function installPreload() {
  const logPath = process.env.OBSIDIAN_VAULT_FS_AUDIT_LOG;
  const fakeXdevDir = process.env.OBSIDIAN_VAULT_FS_AUDIT_FAKE_XDEV_DIR;
  if (!logPath && !fakeXdevDir) return;
  if (globalThis[INSTALL_KEY]) return;
  globalThis[INSTALL_KEY] = true;

  const openFds = new Map();
  const procScript = process.argv[1] ? path.basename(process.argv[1]) : "unknown";
  let internalDepth = 0;

  function withInternal(fn) {
    internalDepth++;
    try {
      return fn();
    } finally {
      internalDepth--;
    }
  }

  function emit(op, api, details = {}) {
    if (!logPath || internalDepth > 0) return;
    withInternal(() => {
      const entry = {
        ts: new Date().toISOString(),
        pid: process.pid,
        proc: procScript,
        op,
        api,
        ...details,
      };
      try {
        raw.appendFileSync(logPath, JSON.stringify(entry) + "\n", "utf8");
      } catch {
        // Never crash the server if the test harness already removed the log directory on teardown.
      }
    });
  }

  function resolveFdOrPath(target) {
    if (typeof target === "number") {
      return openFds.get(target) ?? { logical: null, physical: null, fd: target };
    }
    if (target && typeof target === "object" && typeof target.fd === "number") {
      return openFds.get(target.fd) ?? { logical: null, physical: null, fd: target.fd };
    }
    return inspectPath(target);
  }

  function trackFd(fd, pathLike) {
    if (typeof fd !== "number" || fd < 0) return;
    const info = inspectPath(pathLike);
    if (info) openFds.set(fd, info);
  }

  function untrackFd(fd) {
    if (typeof fd === "number") openFds.delete(fd);
  }

  // Optional cross-volume boundary shim (only when OBSIDIAN_VAULT_FS_AUDIT_FAKE_XDEV_DIR is set).
  const xdevLogical = fakeXdevDir ? path.resolve(stripWinLongPrefix(fakeXdevDir)) : null;
  const xdevPhysical = fakeXdevDir ? resolvePhysical(xdevLogical) : null;
  const isInFakeXdev = (candidate) => {
    if (!xdevLogical) return false;
    const info = inspectPath(candidate);
    if (!info) return false;
    return relativeInside(xdevLogical, info.logical) !== null
      || relativeInside(xdevPhysical, info.physical) !== null;
  };
  const patchStatForXdev = (statResult, candidate) => {
    if (!statResult || !isInFakeXdev(candidate)) return statResult;
    const clone = Object.create(Object.getPrototypeOf(statResult));
    Object.assign(clone, statResult);
    clone.dev = typeof statResult.dev === "bigint" ? (statResult.dev ^ 0x7777n) : (statResult.dev ^ 0x7777);
    return clone;
  };
  const makeExdevError = () => {
    const err = new Error("EXDEV: cross-device link not permitted, link");
    err.code = "EXDEV";
    err.errno = -18;
    err.syscall = "link";
    return err;
  };

  function wrapSimple(targetObj, name, op, apiPrefix, extractor) {
    const original = targetObj[name];
    if (typeof original !== "function") return;
    targetObj[name] = function wrappedFs(...args) {
      if (internalDepth > 0) return original.apply(this, args);
      const details = withInternal(() => extractor(args));
      if (details !== null) emit(op, `${apiPrefix}.${name}`, details);
      return original.apply(this, args);
    };
  }

  function wrapAsyncSimple(targetObj, name, op, apiPrefix, extractor) {
    const original = targetObj[name];
    if (typeof original !== "function") return;
    targetObj[name] = async function wrappedFsp(...args) {
      if (internalDepth > 0) return original.apply(this, args);
      const details = withInternal(() => extractor(args));
      if (details !== null) emit(op, `${apiPrefix}.${name}`, details);
      return original.apply(this, args);
    };
  }

  const singlePath = (args) => ({ target: inspectPath(args[0]) });
  const fdOrPath = (args) => ({ target: resolveFdOrPath(args[0]) });
  const onlyTrackedFd = (args) => {
    const fd = typeof args[0] === "number" ? args[0] : -1;
    if (fd <= 2) return null;
    const info = openFds.get(fd);
    return info ? { target: info, fd } : null;
  };
  const renamePaths = (args) => ({ target: inspectPath(args[0]), dest: inspectPath(args[1]) });
  const copyPaths = (args) => ({ source: inspectPath(args[0]), target: inspectPath(args[1]) });
  const linkPaths = (args) => ({ source: inspectPath(args[0]), target: inspectPath(args[1]) });

  // --- Patch node:fs (sync + callback) ---
  for (const [name, op, ext] of [
    ["unlink", "unlink", singlePath],
    ["unlinkSync", "unlink", singlePath],
    ["rm", "rm", singlePath],
    ["rmSync", "rm", singlePath],
    ["rmdir", "rmdir", singlePath],
    ["rmdirSync", "rmdir", singlePath],
    ["rename", "rename", renamePaths],
    ["renameSync", "rename", renamePaths],
    ["truncate", "truncate", singlePath],
    ["truncateSync", "truncate", singlePath],
    ["ftruncate", "ftruncate", fdOrPath],
    ["ftruncateSync", "ftruncate", fdOrPath],
    ["writeFile", "writeFile", fdOrPath],
    ["writeFileSync", "writeFile", fdOrPath],
    ["appendFile", "appendFile", fdOrPath],
    ["appendFileSync", "appendFile", fdOrPath],
    ["write", "write", onlyTrackedFd],
    ["writeSync", "write", onlyTrackedFd],
    ["writev", "write", onlyTrackedFd],
    ["writevSync", "write", onlyTrackedFd],
    ["createWriteStream", "createWriteStream", singlePath],
    ["copyFile", "copyFile", copyPaths],
    ["copyFileSync", "copyFile", copyPaths],
    ["cp", "cp", copyPaths],
    ["cpSync", "cp", copyPaths],
    ["mkdir", "mkdir", singlePath],
    ["mkdirSync", "mkdir", singlePath],
    ["mkdtemp", "mkdtemp", singlePath],
    ["mkdtempSync", "mkdtemp", singlePath],
    ["symlink", "symlink", copyPaths],
    ["symlinkSync", "symlink", copyPaths],
    ["utimes", "utimes", singlePath],
    ["utimesSync", "utimes", singlePath],
    ["lutimes", "utimes", singlePath],
    ["lutimesSync", "utimes", singlePath],
    ["futimes", "utimes", fdOrPath],
    ["futimesSync", "utimes", fdOrPath],
    ["chmod", "chmod", singlePath],
    ["chmodSync", "chmod", singlePath],
    ["lchmod", "chmod", singlePath],
    ["lchmodSync", "chmod", singlePath],
    ["fchmod", "chmod", fdOrPath],
    ["fchmodSync", "chmod", fdOrPath],
    ["chown", "chown", singlePath],
    ["chownSync", "chown", singlePath],
    ["lchown", "chown", singlePath],
    ["lchownSync", "chown", singlePath],
    ["fchown", "chown", fdOrPath],
    ["fchownSync", "chown", fdOrPath],
  ]) {
    wrapSimple(rawFs, name, op, "fs", ext);
  }

  // link / linkSync (with optional fake XDEV shim)
  {
    const origLink = rawFs.link;
    rawFs.link = function wrappedLink(...args) {
      if (internalDepth > 0) return origLink.apply(this, args);
      emit("link", "fs.link", withInternal(() => linkPaths(args)));
      if (xdevLogical && withInternal(() => isInFakeXdev(args[0]) !== isInFakeXdev(args[1]))) {
        const cb = args[args.length - 1];
        if (typeof cb === "function") {
          queueMicrotask(() => cb(makeExdevError()));
          return;
        }
        throw makeExdevError();
      }
      return origLink.apply(this, args);
    };
    const origLinkSync = rawFs.linkSync;
    rawFs.linkSync = function wrappedLinkSync(...args) {
      if (internalDepth > 0) return origLinkSync.apply(this, args);
      emit("link", "fs.linkSync", withInternal(() => linkPaths(args)));
      if (xdevLogical && withInternal(() => isInFakeXdev(args[0]) !== isInFakeXdev(args[1]))) {
        throw makeExdevError();
      }
      return origLinkSync.apply(this, args);
    };
  }

  // open / openSync / close / closeSync (track fds + log write opens)
  {
    const origOpenSync = rawFs.openSync;
    rawFs.openSync = function wrappedOpenSync(...args) {
      if (internalDepth > 0) return origOpenSync.apply(this, args);
      const flags = openFlagsFromArgs(args);
      if (isWriteOpenFlags(flags)) {
        emit("open_write", "fs.openSync", { target: withInternal(() => inspectPath(args[0])), flags });
      }
      const fd = origOpenSync.apply(this, args);
      withInternal(() => trackFd(fd, args[0]));
      return fd;
    };

    const origOpen = rawFs.open;
    rawFs.open = function wrappedOpen(...args) {
      if (internalDepth > 0) return origOpen.apply(this, args);
      const flags = openFlagsFromArgs(args);
      if (isWriteOpenFlags(flags)) {
        emit("open_write", "fs.open", { target: withInternal(() => inspectPath(args[0])), flags });
      }
      const cbIndex = args.length - 1;
      const cb = args[cbIndex];
      if (typeof cb === "function") {
        const nextArgs = args.slice();
        nextArgs[cbIndex] = function wrappedOpenCb(err, fd) {
          if (!err && typeof fd === "number") withInternal(() => trackFd(fd, args[0]));
          return cb.apply(this, arguments);
        };
        return origOpen.apply(this, nextArgs);
      }
      return origOpen.apply(this, args);
    };

    const origCloseSync = rawFs.closeSync;
    rawFs.closeSync = function wrappedCloseSync(fd) {
      try {
        return origCloseSync.call(this, fd);
      } finally {
        untrackFd(fd);
      }
    };

    const origClose = rawFs.close;
    rawFs.close = function wrappedClose(fd, ...rest) {
      untrackFd(fd);
      return origClose.call(this, fd, ...rest);
    };
  }

  // --- Patch node:fs/promises (and mirror onto fs.promises) ---
  for (const [name, op, ext] of [
    ["unlink", "unlink", singlePath],
    ["rm", "rm", singlePath],
    ["rmdir", "rmdir", singlePath],
    ["rename", "rename", renamePaths],
    ["truncate", "truncate", singlePath],
    ["writeFile", "writeFile", fdOrPath],
    ["appendFile", "appendFile", fdOrPath],
    ["copyFile", "copyFile", copyPaths],
    ["cp", "cp", copyPaths],
    ["mkdir", "mkdir", singlePath],
    ["mkdtemp", "mkdtemp", singlePath],
    ["symlink", "symlink", copyPaths],
    ["utimes", "utimes", singlePath],
    ["lutimes", "utimes", singlePath],
    ["chmod", "chmod", singlePath],
    ["lchmod", "chmod", singlePath],
    ["chown", "chown", singlePath],
    ["lchown", "chown", singlePath],
  ]) {
    wrapAsyncSimple(rawFsp, name, op, "fs/promises", ext);
    if (rawFs.promises && rawFs.promises !== rawFsp) {
      rawFs.promises[name] = rawFsp[name];
    }
  }

  // fsp.link (with optional fake XDEV shim)
  {
    const origFspLink = rawFsp.link;
    rawFsp.link = async function wrappedFspLink(...args) {
      if (internalDepth > 0) return origFspLink.apply(this, args);
      emit("link", "fs/promises.link", withInternal(() => linkPaths(args)));
      if (xdevLogical && withInternal(() => isInFakeXdev(args[0]) !== isInFakeXdev(args[1]))) {
        throw makeExdevError();
      }
      return origFspLink.apply(this, args);
    };
    if (rawFs.promises && rawFs.promises !== rawFsp) rawFs.promises.link = rawFsp.link;
  }

  // FileHandle.prototype instrumentation (lazy + eager via rawFsp.open)
  let fileHandlePatched = false;
  function patchFileHandlePrototype(handle) {
    if (fileHandlePatched || !handle) return;
    const proto = Object.getPrototypeOf(handle);
    if (!proto) return;
    fileHandlePatched = true;

    for (const [method, op] of [
      ["truncate", "ftruncate"],
      ["write", "write"],
      ["writev", "write"],
      ["writeFile", "writeFile"],
      ["appendFile", "appendFile"],
      ["chmod", "chmod"],
      ["utimes", "utimes"],
      ["chown", "chown"],
      ["createWriteStream", "createWriteStream"],
    ]) {
      const orig = proto[method];
      if (typeof orig !== "function") continue;
      proto[method] = function wrappedFileHandleMethod(...args) {
        const info = openFds.get(this.fd);
        emit(op, `FileHandle.${method}`, { target: info ?? { logical: null, physical: null, fd: this.fd }, fd: this.fd });
        return orig.apply(this, args);
      };
    }

    const origClose = proto.close;
    if (typeof origClose === "function") {
      proto.close = async function wrappedFileHandleClose(...args) {
        const fd = this.fd;
        try {
          return await origClose.apply(this, args);
        } finally {
          untrackFd(fd);
        }
      };
    }
  }

  // fsp.open (track FileHandle fd + patch prototype + log write opens)
  {
    const origFspOpen = rawFsp.open;
    rawFsp.open = async function wrappedFspOpen(...args) {
      if (internalDepth > 0) return origFspOpen.apply(this, args);
      const flags = openFlagsFromArgs(args);
      if (isWriteOpenFlags(flags)) {
        emit("open_write", "fs/promises.open", { target: withInternal(() => inspectPath(args[0])), flags });
      }
      const handle = await origFspOpen.apply(this, args);
      patchFileHandlePrototype(handle);
      withInternal(() => trackFd(handle.fd, args[0]));
      return handle;
    };
    if (rawFs.promises && rawFs.promises !== rawFsp) rawFs.promises.open = rawFsp.open;
  }

  // Optional stat/lstat dev patching for fake XDEV shim
  if (xdevLogical) {
    for (const name of ["statSync", "lstatSync"]) {
      const orig = rawFs[name];
      rawFs[name] = function wrappedStatSync(...args) {
        const res = orig.apply(this, args);
        if (internalDepth > 0) return res;
        return withInternal(() => patchStatForXdev(res, args[0]));
      };
    }
    for (const name of ["stat", "lstat"]) {
      const orig = rawFs[name];
      rawFs[name] = function wrappedStat(...args) {
        if (internalDepth > 0) return orig.apply(this, args);
        const cbIndex = args.length - 1;
        const cb = args[cbIndex];
        if (typeof cb === "function") {
          const next = args.slice();
          next[cbIndex] = function wrappedStatCb(err, st) {
            return cb.call(this, err, err ? st : withInternal(() => patchStatForXdev(st, args[0])));
          };
          return orig.apply(this, next);
        }
        return orig.apply(this, args);
      };
      const origP = rawFsp[name];
      rawFsp[name] = async function wrappedFspStat(...args) {
        const res = await origP.apply(this, args);
        if (internalDepth > 0) return res;
        return withInternal(() => patchStatForXdev(res, args[0]));
      };
      if (rawFs.promises && rawFs.promises !== rawFsp) rawFs.promises[name] = rawFsp[name];
    }
  }

  module.syncBuiltinESMExports();
}

installPreload();
