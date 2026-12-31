import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER_NAME = "optimike-obsidian";
export const PACKAGE_NAME = "optimike-obsidian-mcp";
/** The package this code runs from. */
export const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function packageVersion(root = packageRoot): string {
  return (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }).version;
}

/** Same base directory as the server's own journals. */
export function stateBase(): string {
  return process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
}

export const installRoot = (): string => path.join(stateBase(), PACKAGE_NAME, "install");
export const backupsDirectory = (): string => path.join(installRoot(), "backups");
/** Starts the current HTTP server, whichever version the calling AI session was opened with. */
export const serverEntryPath = (): string => path.join(installRoot(), "server.mjs");
export const launcherPath = (): string => path.join(installRoot(), "launch.mjs");

const appData = (): string => process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");

/** Where Obsidian may keep its list of vaults, most common place first. */
export function obsidianProfiles(): string[] {
  const home = os.homedir();
  if (process.platform === "win32") return [path.join(appData(), "obsidian")];
  if (process.platform === "darwin") return [path.join(home, "Library", "Application Support", "obsidian")];
  return [
    path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "obsidian"),
    path.join(home, ".var", "app", "md.obsidian.Obsidian", "config", "obsidian"),
    path.join(home, "snap", "obsidian", "current", ".config", "obsidian"),
  ];
}

export function claudeDesktopDirectories(): string[] {
  const home = os.homedir();
  if (process.platform === "win32") {
    const packages = path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Packages");
    let store: string[] = [];
    try {
      store = fs
        .readdirSync(packages)
        .filter((name) => /^Claude_/u.test(name))
        .map((name) => path.join(packages, name, "LocalCache", "Roaming", "Claude"));
    } catch {
      // No Microsoft Store packages on this profile.
    }
    return [path.join(appData(), "Claude"), ...store];
  }
  if (process.platform === "darwin") return [path.join(home, "Library", "Application Support", "Claude")];
  return [path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "Claude")];
}

export function claudeCodeConfig(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), ".claude.json");
}

export const codexDirectory = (): string => process.env.CODEX_HOME || path.join(os.homedir(), ".codex");

export function onPath(command: string): string | undefined {
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const directory of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = path.join(directory, command + extension);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Not here.
      }
    }
  }
  return undefined;
}

/**
 * The path written in the AI configurations must survive a Node update:
 * Homebrew keeps a stable link beside its versioned directory, also for node@22 and the like.
 */
export function stableNodePath(): string {
  const running = fs.realpathSync(process.execPath);
  const keg = /^(.*)\/Cellar\/([^/]+)\//u.exec(running);
  for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node", ...(keg ? [`${keg[1]}/opt/${keg[2]}/bin/node`] : [])]) {
    try {
      if (process.platform !== "win32" && fs.realpathSync(candidate) === running) return candidate;
    } catch {
      // Not installed there.
    }
  }
  return running;
}
