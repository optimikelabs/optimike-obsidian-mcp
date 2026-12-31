import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { editFile, parseJsonObject, readIfPresent, setJson } from "./files.js";
import { backupsDirectory, obsidianProfiles, onPath } from "./paths.js";
import { readLocalRest } from "./localRest.js";
import { SetupStop } from "./report.js";

export type KnownVault = { id: string; path: string; open: boolean };

/** The profile in use, or the default one when Obsidian has never run. */
export function obsidianProfile(): string {
  const profiles = obsidianProfiles();
  return profiles.find((directory) => fs.existsSync(path.join(directory, "obsidian.json"))) ?? profiles[0]!;
}

export function samePath(left: string, right: string): boolean {
  const normalize = (value: string): string => {
    let resolved = path.resolve(value);
    try {
      resolved = fs.realpathSync.native(resolved);
    } catch {
      // Compare the path as written.
    }
    return process.platform === "linux" ? resolved : resolved.toLowerCase();
  };
  return normalize(left) === normalize(right);
}

export function knownVaults(): KnownVault[] {
  const file = path.join(obsidianProfile(), "obsidian.json");
  const settings = parseJsonObject(readIfPresent(file)?.toString("utf8") ?? "", file);
  const vaults = (settings.vaults ?? {}) as Record<string, { path?: unknown; open?: unknown }>;
  return Object.entries(vaults)
    .filter(([, vault]) => typeof vault?.path === "string" && fs.existsSync(vault.path))
    .map(([id, vault]) => ({ id, path: vault.path as string, open: vault.open === true }));
}

/** Reads the lock Obsidian holds on its own profile, so another profile is never mistaken for it. */
export function obsidianIsRunning(): boolean {
  const profile = obsidianProfile();
  if (process.platform === "win32") {
    try {
      fs.closeSync(fs.openSync(path.join(profile, "lockfile"), "r+"));
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }
  let owner: string;
  try {
    owner = fs.readlinkSync(path.join(profile, "SingletonLock"));
  } catch {
    return false;
  }
  try {
    process.kill(Number(owner.slice(owner.lastIndexOf("-") + 1)), 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Obsidian only opens vaults of its own list. Call this while it is closed. */
export function registerVault(vault: string): void {
  editFile(path.join(obsidianProfile(), "obsidian.json"), backupsDirectory(), (text) =>
    setJson(text, "obsidian.json", ["vaults", randomBytes(8).toString("hex")], { path: vault, ts: Date.now() }),
  );
}

function windowsExecutable(): string | undefined {
  return [
    path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Obsidian", "Obsidian.exe"),
    path.join(process.env.LOCALAPPDATA ?? "", "Obsidian", "Obsidian.exe"),
    path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Obsidian", "Obsidian.exe"),
  ].find((file) => fs.existsSync(file));
}

/**
 * The default application always opens the real profile of the signed-in user.
 * When the environment points elsewhere (portable profile, test), opening it
 * would act on the wrong vaults: the human opens it instead.
 */
function defaultApplicationUsesThisProfile(): boolean {
  const home = os.userInfo().homedir;
  const expected =
    process.platform === "win32"
      ? path.join(home, "AppData", "Roaming", "obsidian")
      : path.join(home, "Library", "Application Support", "obsidian");
  return process.platform === "linux" || samePath(expected, obsidianProfile());
}

/** Command that opens a vault, or undefined when the human must do it. */
export function openCommand(vault: string): { command: string; args: string[] } | undefined {
  const known = knownVaults().find((candidate) => samePath(candidate.path, vault));
  if (!known) return undefined;
  const uri = `obsidian://open?vault=${known.id}`;
  const custom = process.env.OPTIMIKE_OBSIDIAN_COMMAND;
  if (custom) return /\.[cm]?js$/iu.test(custom) ? { command: process.execPath, args: [custom, uri] } : { command: custom, args: [uri] };
  if (!defaultApplicationUsesThisProfile()) return undefined;
  if (process.platform === "win32") {
    const command = windowsExecutable();
    return command ? { command, args: [uri] } : undefined;
  }
  if (process.platform === "darwin") return { command: "/usr/bin/open", args: ["-a", "Obsidian", uri] };
  const command = onPath("obsidian") ?? onPath("xdg-open");
  return command ? { command, args: [uri] } : undefined;
}

export function obsidianIsInstalled(): boolean {
  if (process.env.OPTIMIKE_OBSIDIAN_COMMAND) return true;
  if (process.platform === "win32") return Boolean(windowsExecutable()) || fs.existsSync(obsidianProfile());
  if (process.platform === "darwin") {
    return ["/Applications/Obsidian.app", path.join(os.homedir(), "Applications", "Obsidian.app")].some((app) => fs.existsSync(app));
  }
  return Boolean(onPath("obsidian")) || fs.existsSync(obsidianProfile());
}

export async function openVault(vault: string): Promise<boolean> {
  const target = openCommand(vault);
  if (!target) return false;
  const child = spawn(target.command, target.args, { detached: true, stdio: "ignore" });
  return new Promise((resolve) => {
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}

async function rest(vault: string, route: string, init: RequestInit = {}): Promise<Response | undefined> {
  const settings = readLocalRest(vault);
  if (!settings?.key || !settings.http) return undefined;
  try {
    return await fetch(`http://127.0.0.1:${settings.port}${route}`, {
      ...init,
      headers: { Authorization: `Bearer ${settings.key}`, ...init.headers },
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    return undefined;
  }
}

export type RestState = "ready" | "closed" | "other-vault";

/** `other-vault`: something answers on this vault's port but refuses its key. */
export async function restState(vault: string): Promise<RestState> {
  const response = await rest(vault, "/");
  if (!response) return "closed";
  const body = (await response.json().catch(() => ({}))) as { authenticated?: boolean };
  return body.authenticated === true ? "ready" : "other-vault";
}

export async function waitForRest(vault: string, seconds: number): Promise<RestState> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const state = await restState(vault);
    if (state !== "closed" || Date.now() >= deadline) return state;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

export async function runCommand(vault: string, command: string): Promise<void> {
  await rest(vault, `/commands/${command}/`, { method: "POST" });
}

/** The answer of one of our plugins, or undefined when it is not running. */
export async function pluginStatus(vault: string, id: string): Promise<{ version?: string } | undefined> {
  const route = id === "obsidian-bases-bridge" ? "atomic/status" : "status";
  const response = await rest(vault, `/extensions/${id}/${route}`);
  if (!response?.ok) return undefined;
  return ((await response.json().catch(() => ({}))) as { plugin?: { version?: string } }).plugin;
}

/** Saves the open note, then reloads the window, as its own command palette would. */
export async function reloadObsidian(vault: string): Promise<void> {
  await runCommand(vault, "editor:save-file");
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await runCommand(vault, "app:reload");
  // Old routes answer until the window goes away: wait for the gap first.
  for (let attempt = 0; attempt < 40 && (await restState(vault)) === "ready"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export function quitRequired(what: string): SetupStop {
  return new SetupStop(
    "QUIT_OBSIDIAN",
    `Obsidian is open. ${what} needs it closed, because Obsidian would overwrite its own settings.`,
    "Ask the user to quit Obsidian completely (not only close the window), then run the same command again. Never kill the process yourself. Obsidian is reopened for them.",
    3,
  );
}
