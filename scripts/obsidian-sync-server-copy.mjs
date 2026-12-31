import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createFilesystemWriteAuthority } from "../dist/services/operations/headlessWriteAuthority.js";

// What a bidirectional pass of obsidian-headless 0.0.14 would delete or send, worked out from its state and the
// disk before it starts. The rules below are those of its cli.js: change them only with the version they describe.
const TYPES = Object.entries({
  image: ["bmp", "png", "jpg", "jpeg", "gif", "svg", "webp", "avif"],
  audio: ["mp3", "wav", "m4a", "3gp", "flac", "ogg", "oga", "opus", "webm"],
  video: ["mp4", "webm", "ogv", "mov", "mkv"],
  pdf: ["pdf"],
});
const SETTINGS = {
  "app.json": "app", "types.json": "app", "appearance.json": "appearance", "hotkeys.json": "hotkey",
  "core-plugins.json": "core-plugin", "core-plugins-migration.json": "core-plugin", "community-plugins.json": "community-plugin",
};

function extension(file) {
  const name = file.slice(file.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

// Its allowSyncFile: whether this device syncs a path.
function syncs(file, folder, { excluded, fileTypes, configs, configDir }) {
  if (excluded.some(root => (folder && file === root) || file.startsWith(root + "/"))) return false;
  if (!folder && file.startsWith(configDir + "/")) {
    const setting = file.slice(configDir.length + 1);
    const parts = setting.split("/");
    const name = parts.at(-1);
    if (parts.some(part => part === "node_modules" || part.startsWith(".")) ||
        ["workspace.json", "workspace-mobile.json"].includes(setting)) return false;
    const category = SETTINGS[setting] ??
      (parts[0] === "themes" && parts.length === 3 && ["theme.css", "manifest.json"].includes(name) ||
        parts[0] === "snippets" && parts.length === 2 && extension(name) === "css" ? "appearance-data"
      : parts.length === 1 && extension(name) === "json" ? "core-plugin-data"
      : parts[0] === "plugins" && parts.length === 3 &&
        ["manifest.json", "main.js", "styles.css", "data.json"].includes(name) ? "community-plugin-data" : undefined);
    return configs.includes(category);
  }
  if (file.startsWith(".")) return false;
  if (folder) return true;
  const kind = extension(file);
  if (["md", "canvas", "base"].includes(kind)) return true;
  const types = TYPES.filter(([, kinds]) => kinds.includes(kind)).map(([type]) => type);
  return (types.length ? types : ["unsupported"]).some(type => fileTypes.includes(type));
}

// Its listing of the vault: names composed (NFC) with ordinary spaces, nothing under a dot name except the
// settings it can sync, which stop three levels down.
async function listCopy(vault, { configs, configDir }) {
  const files = [];
  const folders = new Set();
  const names = new Set();
  const gone = error => { if (error.code !== "ENOENT") throw error; };
  const visit = async (directory, parent, levels) => {
    const listed = await readdir(directory).catch(gone) ?? [];
    await Promise.all(listed.map(async name => {
      if (!levels && name.startsWith(".")) return;
      const target = path.join(directory, name);
      const entry = await lstat(target).catch(gone);
      if (!entry) return;
      if (entry.isSymbolicLink()) {
        // Ignored inside the vault, but followed outside it: this copy would then send another folder. In the settings,
        // ob follows every link, and a broken one makes it miss all of them.
        if (levels) throw Error("Link in the settings");
        const relative = path.relative(vault, await realpath(target).catch(() => vault));
        if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw Error("Link leaving the vault");
        return;
      }
      if (!entry.isFile() && !entry.isDirectory()) return;
      const file = (parent + name).replace(/[\u00A0\u202F]/gu, " ").normalize("NFC");
      // Two names that ob reads as one: it lists only one of them, and deletes on the server what the other holds.
      if (names.has(file)) throw Object.assign(Error("Name collision"), { refusal: "server_copy_name_collision" });
      names.add(file);
      if (entry.isFile()) files.push({ file, target, mtime: Math.round(entry.mtimeMs), size: entry.size });
      if (!entry.isDirectory()) return;
      folders.add(file);
      if (levels !== 1) await visit(target, parent + name + "/", levels && levels - 1);
    }));
  };
  await visit(vault, "", 0);
  if (configs.length) {
    const settings = path.join(vault, configDir);
    if ((await lstat(settings).catch(gone))?.isSymbolicLink()) throw Error("Link in the settings");
    await visit(settings, configDir + "/", 3);
  }
  return { files, folders, names };
}

function readState(filename) {
  const local = new Map();
  const server = new Map();
  const pending = new Map();
  // No state yet: ob knows nothing of the server, so every file here is new to it.
  if (!existsSync(filename)) return { local, server, pending };
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    for (const { path: file, data } of database.prepare("SELECT path, data FROM local_files").iterate()) local.set(file, JSON.parse(data));
    for (const { path: file, data } of database.prepare("SELECT path, data FROM server_files").iterate()) server.set(file, JSON.parse(data));
    for (const { data } of database.prepare("SELECT data FROM pending_files ORDER BY uid").iterate()) {
      const record = JSON.parse(data);
      pending.set(record.path, [...pending.get(record.path) ?? [], record]);
    }
  } finally {
    database.close();
  }
  return { local, server, pending };
}

// Take and release the lock of the server's write worker, once the receipt refuses new writes: a write it had already
// admitted is then over. Only a producer with the same system account, home folder and vault path shares that lock.
async function writeInProgress(vault) {
  try {
    await createFilesystemWriteAuthority(vault).lock.checkSyncAdmission(undefined, 1, { waitMs: 10_000 });
    return false;
  } catch (error) {
    if (["headless_vault_lock_busy", "headless_vault_lock_overdue"].includes(error.details?.reasonCode)) return true;
    throw error;
  }
}

/** Why a pass must not start from this copy, or null. Details are counts: a path never leaves this function. */
export async function serverCopyRefusal(vault, state, client, { limit, accepted }) {
  if (client.conflictStrategy !== "conflict") return { refusal: "server_copy_conflict_strategy" };
  if (!existsSync(path.join(state, "config.json"))) return { refusal: "sync_state_unknown" };
  if (await writeInProgress(vault)) return { refusal: "server_copy_write_in_progress" };
  const { local, server, pending } = readState(path.join(state, "state.db"));
  const { files, folders, names } = await listCopy(vault, client);

  // ob applies what the server announced (pending) first: such a file is downloaded again, not deleted.
  // A folder in the place of a file replaces it on the server, which loses it as well.
  let missing = 0;
  for (const [file, { folder, deleted }] of server) {
    if (deleted || !syncs(file, folder, client)) continue;
    if (folders.has(file) ? !folder : !names.has(file) && !pending.has(file)) missing++;
  }
  if (missing) return { refusal: "server_copy_missing_files", detail: missing + " missing" };

  let changed = 0;
  for (const { file, target, mtime, size } of files) {
    if (!syncs(file, false, client)) continue;
    // ob keeps the hash of a file whose date and size did not move, except for settings. Sizes on the server
    // are encrypted ones and dates move alone, so only the hash tells whether the content differs.
    const known = file.startsWith(".") ? undefined : local.get(file);
    const hash = known?.hash && known.mtime === mtime && known.size === size ? known.hash
      : createHash("sha256").update(await readFile(target)).digest("hex");
    const announced = pending.get(file) ?? [];
    if ([server.get(file), ...announced].some(record => record && !record.folder && !record.deleted && record.hash === hash)) continue;
    const last = announced.at(-1);
    if (last && !last.deleted && !last.folder && !file.startsWith(".")) {
      // Neither the version before nor the one announced: a cut download, or a change made on both sides. ob would send
      // this file over the announced one. It keeps both versions only for a note already synced, and not when the
      // announced version is the one this copy had last synced.
      if (last.initial || extension(file) !== "md" || local.get(file)?.synchash === last.hash) {
        return { refusal: "server_copy_diverged_file" };
      }
    }
    changed++;
  }
  return changed > limit && changed !== accepted
    ? { refusal: "server_copy_too_many_changes", detail: changed + " changed, limit " + limit } : null;
}
