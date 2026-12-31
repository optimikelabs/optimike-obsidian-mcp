import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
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
// settings it can sync, which stop three levels down. "folders" tells, for each name, whether it is a folder.
async function listCopy(vault, { configs, configDir }) {
  const files = [];
  const folders = new Map();
  const gone = error => { if (error.code !== "ENOENT") throw error; };
  const refuse = refusal => { throw Object.assign(Error(refusal), { refusal }); };
  const visit = async (directory, parent, levels) => {
    const listed = await readdir(directory).catch(gone) ?? [];
    await Promise.all(listed.map(async name => {
      if (!levels && name.startsWith(".")) return;
      const target = path.join(directory, name);
      const entry = await lstat(target).catch(gone);
      if (!entry) return;
      // ob does not list every link, but it writes what it downloads through all of them, even out of the vault. Excluded
      // folders count too: on a disk that ignores case, a note announced as "private/a" goes through "Private".
      if (entry.isSymbolicLink()) refuse("server_copy_link");
      if (!entry.isFile() && !entry.isDirectory()) return;
      const file = (parent + name).replace(/[\u00A0\u202F]/gu, " ").normalize("NFC");
      // Two names that ob reads as one: it lists only one of them, and deletes on the server what the other holds.
      if (folders.has(file)) refuse("server_copy_name_collision");
      folders.set(file, entry.isDirectory());
      if (entry.isFile()) files.push({ file, target, mtime: Math.round(entry.mtimeMs), size: entry.size });
      if (entry.isDirectory() && levels !== 1) await visit(target, parent + name + "/", levels && levels - 1);
    }));
  };
  await visit(vault, "", 0);
  if (configs.length) {
    const settings = path.join(vault, configDir);
    if ((await lstat(settings).catch(gone))?.isSymbolicLink()) refuse("server_copy_link");
    await visit(settings, configDir + "/", 3);
  }
  return { files, folders };
}

function readState(filename) {
  const local = new Map();
  const server = new Map();
  const pending = new Map();
  // No state yet: ob knows nothing of the server.
  if (!existsSync(filename)) return { local, server, pending, known: false };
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
  return { local, server, pending, known: true };
}

// Change the state while nothing else has it open. ob keeps it open as long as it runs, even without its launcher, and
// this lock is refused until then.
function changeState(state, change) {
  const filename = path.join(state, "state.db");
  if (!existsSync(filename)) return null;
  const database = new DatabaseSync(filename);
  try {
    database.exec("PRAGMA busy_timeout = 2000; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
    const result = change(key => database.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value,
      (key, value) => database.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value));
    database.exec("COMMIT");
    return result;
  } catch (error) {
    throw (error.errcode & 255) === 5 ? Object.assign(error, { refusal: "server_copy_ob_running" }) : error;
  } finally {
    database.close();
  }
}

// Once ob has treated an announcement, it erases every one it holds for the same path, even a newer one that it has not
// applied, and its cursor ("version") is already past it: cut there, it never hears of the newer version again, and later
// sends this copy's over it. So the state also keeps, under a key that ob ignores, its cursor after the last complete
// pass. After any other pass, ob goes back to it, and the server announces again all that followed.
const COMPLETE = "server_copy_cursor";

/** Keep the cursor of a pass that has just ended complete. */
export async function keepCursor(state) {
  changeState(state, (get, set) => set(COMPLETE, get("version") ?? "0"));
}

/** Go back to the cursor of the last complete pass, or tell why a pass must not start from this state, or null. */
export async function cursorRefusal(state, lastPassComplete) {
  return changeState(state, (get, set) => {
    const [version, complete] = [Number(get("version") ?? 0), get(COMPLETE)];
    if (complete !== undefined) {
      if (version > Number(complete)) set("version", complete);
    } else if (lastPassComplete && get("initial") === "false") {
      set(COMPLETE, String(version));
    } else if (version) {
      // A first download that was cut, or a pass from before this key: nothing tells what is missing.
      return "server_copy_incomplete";
    }
    return null;
  });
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
export async function serverCopyRefusal(vault, state, client, { limit, newLimit, accepted, fresh }) {
  if (client.conflictStrategy !== "conflict") return { refusal: "server_copy_conflict_strategy" };
  if (!existsSync(path.join(state, "config.json"))) return { refusal: "sync_state_unknown" };
  if (await writeInProgress(vault)) return { refusal: "server_copy_write_in_progress" };
  if (fresh && ["", "-wal", "-shm"].some(suffix => existsSync(path.join(state, "state.db" + suffix)))) {
    return { refusal: "server_copy_not_fresh", detail: "state.db, state.db-wal or state.db-shm is still there" };
  }
  const { local, server, pending, known: stateKnown } = readState(path.join(state, "state.db"));
  const { files, folders } = await listCopy(vault, client);
  if (fresh) {
    const left = [...folders].filter(([file, folder]) => syncs(file, folder, client)).length;
    return left ? { refusal: "server_copy_not_fresh", detail: left + " synced files or folders still there" } : null;
  }

  // ob applies what the server announced (pending) first: such a file is downloaded again, not deleted.
  let missing = 0;
  for (const [file, { folder, deleted }] of server) {
    if (!deleted && syncs(file, folder, client) && !folders.has(file) && !pending.has(file)) missing++;
  }
  // A folder in the place of a file replaces it on the server, which loses it as well, even when the file is only
  // announced or of a type not synced here. The reverse blocks that folder. Of several announcements ob applies the last.
  for (const [file, folder] of folders) {
    if (syncs(file, folder, client) && [server.get(file), pending.get(file)?.at(-1)]
      .some(record => record && !record.deleted && record.folder !== folder)) missing++;
  }
  if (missing) return { refusal: "server_copy_missing_files", detail: missing + " missing" };

  // A path the server never had replaces nothing there, so new files have their own limit. Without a state, nothing
  // tells them from the others: all count as changes.
  let changed = 0, created = 0;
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
    if (stateKnown && !server.has(file) && !pending.has(file)) created++; else changed++;
  }
  const total = changed + created;
  return (changed > limit || created > newLimit) && total !== accepted
    ? { refusal: "server_copy_too_many_changes", detail: `${changed} changed, limit ${limit}; ${created} new, limit ${newLimit}; total for --accept-changes: ${total}` } : null;
}
