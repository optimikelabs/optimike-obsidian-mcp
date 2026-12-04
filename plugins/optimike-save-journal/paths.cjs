const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function notePath(input) {
  const name = input.normalize("NFC");
  if (name.includes("\\") || name.includes(":") || name.includes("\0") ||
      name.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("Invalid vault-relative path");
  }
  return name;
}

function noteKey(name) {
  return notePath(name).toLowerCase().normalize("NFC");
}

function caseInsensitiveVault(vault) {
  const physical = fs.realpathSync.native(vault);
  function alias(parent, name) {
    const alternative = name.replace(/[a-z]/i, letter =>
      letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase());
    if (alternative === name) return undefined;
    try {
      const original = fs.lstatSync(path.join(parent, name), { bigint: true });
      const alternate = fs.lstatSync(path.join(parent, alternative), { bigint: true });
      return original.dev === alternate.dev && original.ino === alternate.ino;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }
  // Probe an existing entry inside the vault, without creating a test file.
  // An empty vault has no child to probe, so use its directory on the volume.
  const directory = fs.opendirSync(physical);
  try {
    for (let i = 0; i < 64; i++) {
      const entry = directory.readSync();
      if (!entry) break;
      const result = alias(physical, entry.name);
      if (result !== undefined) return result;
    }
  } finally { directory.closeSync(); }
  return alias(path.dirname(physical), path.basename(physical)) ?? false;
}

function isNote(name) {
  return typeof name === "string" && /\.md$/i.test(name);
}

function localRoot(env = process.env) {
  const home = os.homedir();
  const base = process.platform === "win32" ? env.LOCALAPPDATA
    : process.platform === "darwin" ? path.join(home, "Library", "Application Support")
    : env.XDG_DATA_HOME || path.join(home, ".local", "share");
  if (!base || !path.isAbsolute(base)) throw new Error("No absolute local data directory");
  return path.join(base, "optimike-save-journal");
}

function comparable(name) {
  return process.platform === "linux" ? name : name.toLowerCase();
}

function inside(parent, child) {
  const relative = path.relative(comparable(parent), comparable(child));
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." &&
    !relative.startsWith(".." + path.sep));
}

function statIfPresent(name) {
  try {
    return fs.lstatSync(name);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function resolvedWithMissing(name) {
  const stat = statIfPresent(name);
  if (stat) return fs.realpathSync.native(name);
  return path.join(resolvedWithMissing(path.dirname(name)), path.basename(name));
}

function knownSyncRoots() {
  const home = os.homedir();
  const candidates = [
    ...Object.entries(process.env)
      .filter(([key, value]) => /^onedrive(?:consumer|commercial)?$/i.test(key) &&
        value && path.isAbsolute(value))
      .map(([, value]) => value),
    ...["OneDrive", "Dropbox", "Google Drive", "iCloudDrive", "iCloud Drive",
      "Nextcloud", "Syncthing", "Box", "Box Sync", "Library/CloudStorage",
      "Library/Mobile Documents"].map(name => path.join(home, name)),
  ];
  for (const dir of [process.env.APPDATA, process.env.LOCALAPPDATA, home]) {
    if (!dir) continue;
    const info = path.join(dir, dir === home ? ".dropbox" : "Dropbox", "info.json");
    if (!statIfPresent(info)) continue;
    const accounts = JSON.parse(fs.readFileSync(info, "utf8"));
    for (const { path: root } of Object.values(accounts)) {
      if (typeof root === "string" && path.isAbsolute(root)) candidates.push(root);
    }
  }
  return candidates;
}

function validateLocation(directory, vault, syncRoots = knownSyncRoots()) {
  if (!path.isAbsolute(directory) || directory.startsWith("\\\\")) {
    throw new Error("Journal requires an absolute local path");
  }
  const target = path.resolve(directory);
  for (let name = target; ; name = path.dirname(name)) {
    const stat = statIfPresent(name);
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
      throw new Error("Journal path has a non-directory, symlink or junction");
    }
    if (name === path.dirname(name)) break;
  }
  const normalized = resolvedWithMissing(target);
  const protectedRoots = [vault, ...syncRoots].map(root => resolvedWithMissing(path.resolve(root)));
  if (protectedRoots.some(root => inside(root, normalized))) {
    throw new Error("Journal path is inside the vault or a known sync folder");
  }
  return normalized;
}

function safeFile(dir, name) {
  const filename = path.join(dir, name);
  // A pre-existing SQLite sidecar can also redirect writes.
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const stat = statIfPresent(filename + suffix);
    if (stat && (!stat.isFile() || stat.nlink !== 1)) {
      throw new Error("Journal file or sidecar is linked or is not a regular file");
    }
  }
  return filename;
}

function vaultIdFor(vault) {
  return sha256(comparable(fs.realpathSync.native(vault)));
}

function settingsFor(root) {
  const file = safeFile(root, "settings.json");
  const parsed = statIfPresent(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const { retentionDays = 30, maxBytes = 512 * 1024 * 1024, actorId, managedDateFields } = parsed;
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 36_500 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 128 * 1024) {
    throw new Error("Invalid retentionDays or maxBytes");
  }
  if (actorId !== undefined && (typeof actorId !== "string" || !actorId.trim())) {
    throw new Error("Invalid actorId");
  }
  return { retentionDays, maxBytes, actorId, managedDateFields };
}

module.exports = { sha256, notePath, noteKey, caseInsensitiveVault, isNote, localRoot, inside, validateLocation, safeFile, vaultIdFor, settingsFor };
