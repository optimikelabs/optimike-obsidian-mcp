import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { WRITE_BRIDGE, WRITE_SWITCHES, writeBridgeSettings } from "./consent.js";
import { editFile, parseJsonObject, readIfPresent, setJson, sha256, writeAtomic } from "./files.js";
import { processIsAlive } from "./lock.js";
import { LOCAL_REST_ID, LOCAL_REST_RELEASE, localRestSettingsFile, pluginDirectory, readLocalRest } from "./localRest.js";
import { knownVaults, samePath } from "./obsidian.js";
import { backupsDirectory, installRoot } from "./paths.js";
import { portIsFree } from "./ports.js";
import { SetupStop } from "./report.js";
import type { VaultRecord } from "./state.js";

const run = promisify(execFile);
const BASES_BRIDGE = "obsidian-bases-bridge";
const OPERON_BRIDGE = "optimike-operon-bridge";
export const BRIDGES = [WRITE_BRIDGE, BASES_BRIDGE, OPERON_BRIDGE];
export const OUR_PLUGINS = [LOCAL_REST_ID, ...BRIDGES];

/** `save` keeps the record on disk before the change it describes: a run cut in between can still be undone. */
export type Change = { text: string; run: (save?: () => void) => Promise<void> | void };

type Bundle = {
  bundle: { version: string; sourceCommit: string };
  bridges: Array<{ id: string; version: string; files: Array<{ path: string; sha256: string }> }>;
};

export const bundleDirectory = (packageDirectory: string): string => path.join(packageDirectory, "bridge-bundle");

export function readBundle(packageDirectory: string): Bundle {
  const file = path.join(bundleDirectory(packageDirectory), "bridge-bundle.json");
  const bytes = readIfPresent(file);
  if (!bytes) {
    throw new SetupStop(
      "PACKAGE_INCOMPLETE",
      "This package does not contain the Obsidian plugins.",
      "Run the command again with @latest. If it still fails, tell the user to report it on GitHub.",
    );
  }
  return JSON.parse(bytes.toString("utf8")) as Bundle;
}

export function bridgesMatch(packageDirectory: string, vault: string): boolean {
  return readBundle(packageDirectory).bridges.every((bridge) =>
    bridge.files.every((file) => {
      const installed = readIfPresent(path.join(pluginDirectory(vault, bridge.id), path.posix.basename(file.path)));
      return installed !== undefined && sha256(installed) === file.sha256;
    }),
  );
}

async function bridgeTool(packageDirectory: string, args: string[]): Promise<void> {
  const script = path.join(packageDirectory, "scripts", "install-bridge-bundle.mjs");
  try {
    await run(process.execPath, [script, ...args], { windowsHide: true });
  } catch (error) {
    const detail = String((error as { stderr?: string }).stderr ?? "").trim() || "The plugin installer failed.";
    throw new SetupStop("PLUGIN_INSTALL_FAILED", detail, "Tell the user this message and stop. The previous plugin files are still in place.");
  }
}

const CONFIRMED = "--confirm-obsidian-closed-or-reloaded";

/** The release's own transactional installer: checksums, private backup, rollback on failure. */
export async function installBridges(packageDirectory: string, vault: string): Promise<void> {
  const pluginRoot = path.join(vault, ".obsidian", "plugins");
  const backupRoot = path.join(installRoot(), "bridge-backups");
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const lockFile = path.join(pluginRoot, ".optimike-bridge-install.lock");
  const lock = readIfPresent(lockFile);
  if (lock) {
    let owner: { transactionId?: string; pid?: number } = {};
    try {
      owner = JSON.parse(lock.toString("utf8")) as typeof owner;
    } catch {
      // Cut while the lock itself was written.
    }
    const receipt = fs.readdirSync(backupRoot).find((name) => owner.transactionId && name.endsWith(owner.transactionId));
    if (receipt && fs.existsSync(path.join(backupRoot, receipt, "state.json"))) {
      // A run was cut in the middle: its own receipt puts the files back first.
      await bridgeTool(packageDirectory, ["rollback", "--vault", vault, "--backup", path.join(backupRoot, receipt), CONFIRMED]);
    } else if (owner.pid ? !processIsAlive(owner.pid) : Date.now() - fs.statSync(lockFile).mtimeMs > 60_000) {
      // state.json is written once the receipt is complete: without it, no plugin file had been replaced yet.
      if (owner.transactionId && /^[0-9a-f-]{36}$/u.test(owner.transactionId)) {
        fs.rmSync(path.join(pluginRoot, `.optimike-bridge-stage-${owner.transactionId}`), { recursive: true, force: true });
      }
      fs.rmSync(lockFile, { force: true });
    }
  }
  await bridgeTool(packageDirectory, [
    "install",
    "--vault", vault,
    "--bundle", bundleDirectory(packageDirectory),
    "--expected-commit", readBundle(packageDirectory).bundle.sourceCommit,
    "--backup-root", backupRoot,
    CONFIRMED,
  ]);
}

async function downloadLocalRest(): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for (const [name, expected] of Object.entries(LOCAL_REST_RELEASE.files)) {
    let data: Buffer;
    try {
      const response = await fetch(LOCAL_REST_RELEASE.url + name, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      data = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      throw new SetupStop(
        "DOWNLOAD_FAILED",
        `Could not download ${LOCAL_REST_RELEASE.url}${name}: ${(error as Error).message}`,
        "Check the internet connection or proxy with the user, then run the same command again.",
      );
    }
    if (sha256(data) !== expected) {
      throw new SetupStop(
        "CHECKSUM_MISMATCH",
        `${name} of Local REST API ${LOCAL_REST_RELEASE.version} does not have the expected fingerprint. Nothing was installed from it.`,
        "Do not work around this. Tell the user and stop.",
      );
    }
    files.set(name, data);
  }
  return files;
}

function compareVersions(left: string, right: string): number {
  const parts = (value: string): number[] => value.split(/[.-]/u).slice(0, 3).map(Number);
  const [a, b] = [parts(left), parts(right)];
  return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
}

const enabledFile = (vault: string): string => path.join(vault, ".obsidian", "community-plugins.json");

export const enabledPlugins = (vault: string): string[] =>
  parseEnabled(readIfPresent(enabledFile(vault))?.toString("utf8") ?? "", enabledFile(vault));

function parseEnabled(content: string, file: string): string[] {
  const text = content.replace(/^\uFEFF/u, "").trim();
  if (!text) return [];
  try {
    const list: unknown = JSON.parse(text);
    if (Array.isArray(list) && list.every((id) => typeof id === "string")) return list as string[];
  } catch {
    // Reported below.
  }
  throw new SetupStop(
    "CONFIG_INVALID",
    `${file} is not a valid plugin list. It was left untouched.`,
    "Tell the user this file is damaged. Do not rewrite it yourself.",
  );
}

/** Works on the list as it is now: the user may have changed it since the plan was made. */
export function editEnabledPlugins(vault: string, edit: (current: string[]) => string[]): void {
  editFile(enabledFile(vault), backupsDirectory(), (text) => {
    const current = parseEnabled(text, enabledFile(vault));
    const next = edit(current);
    return next.join("\n") === current.join("\n") ? text : `${JSON.stringify(next, null, 2)}\n`;
  });
}

/** A port no other known vault uses and nothing listens on. */
async function chooseRestPort(vault: string): Promise<{ insecurePort: number; port: number }> {
  const taken = new Set<number>();
  for (const other of knownVaults()) {
    if (samePath(other.path, vault)) continue;
    const settings = parseJsonObject(readIfPresent(localRestSettingsFile(other.path))?.toString("utf8") ?? "", localRestSettingsFile(other.path));
    if (Object.keys(settings).length === 0) continue;
    taken.add(typeof settings.insecurePort === "number" ? settings.insecurePort : 27123);
    taken.add(typeof settings.port === "number" ? settings.port : 27124);
  }
  for (let insecurePort = 27123; insecurePort < 27623; insecurePort += 10) {
    const port = insecurePort + 1;
    if (!taken.has(insecurePort) && !taken.has(port) && (await portIsFree(insecurePort)) && (await portIsFree(port))) {
      return { insecurePort, port };
    }
  }
  throw new SetupStop("NO_FREE_PORT", "No free local port was found between 27123 and 27623.", "Tell the user and stop.");
}

/** Everything this vault still needs. An empty list means nothing has to change. */
export async function planVault(packageDirectory: string, record: VaultRecord, writes: boolean | undefined): Promise<Change[]> {
  const vault = record.path;
  const changes: Change[] = [];
  const restDirectory = pluginDirectory(vault, LOCAL_REST_ID);
  const installedManifest = readIfPresent(path.join(restDirectory, "manifest.json"));

  if (!installedManifest) {
    changes.push({
      text: `Download Local REST API ${LOCAL_REST_RELEASE.version} from its GitHub release, check its SHA-256 and copy it to ${restDirectory}`,
      run: async (save) => {
        const files = await downloadLocalRest();
        if (!fs.existsSync(restDirectory)) record.created.push(LOCAL_REST_ID);
        save?.();
        for (const [name, data] of files) writeAtomic(path.join(restDirectory, name), data, 0o644);
      },
    });
  } else {
    const version = String(parseJsonObject(installedManifest.toString("utf8"), "manifest.json").version);
    if (compareVersions(version, LOCAL_REST_RELEASE.minimum) < 0 || compareVersions(version, "6.0.0") >= 0) {
      throw new SetupStop(
        "LOCAL_REST_VERSION",
        `This vault has Local REST API ${version}; a 5.x version from ${LOCAL_REST_RELEASE.minimum} is required.`,
        "Ask the user to update Local REST API in Obsidian (Settings, Community plugins, Check for updates), then run the same command again.",
        3,
      );
    }
  }

  const settingsFile = localRestSettingsFile(vault);
  if (!readLocalRest(vault)?.http) {
    const settings = parseJsonObject(readIfPresent(settingsFile)?.toString("utf8") ?? "", settingsFile);
    const ports = await chooseRestPort(vault);
    // Keep the user's own HTTPS port and only give new plugins a free pair.
    const values = "port" in settings ? { insecurePort: ports.insecurePort } : ports;
    changes.push({
      text: `Turn on the local HTTP server of Local REST API at 127.0.0.1:${ports.insecurePort} (this computer only) in ${settingsFile}`,
      run: (save) => {
        record.localRestBefore ??= Object.fromEntries(
          ["enableInsecureServer", ...Object.keys(values)].map((key) => [key, settings[key] ?? null]),
        );
        save?.();
        // No backup copy: this file holds the key, and `localRestBefore` is enough to go back.
        editFile(settingsFile, undefined, (text) => {
          let next = setJson(text, settingsFile, ["enableInsecureServer"], true);
          // The plugin creates its key on first start; loaded twice in a row, it would keep one and save another.
          if (!settings.apiKey) next = setJson(next, settingsFile, ["apiKey"], randomBytes(32).toString("hex"));
          for (const [key, value] of Object.entries(values)) next = setJson(next, settingsFile, [key], value);
          return next;
        });
      },
    });
  }

  if (!bridgesMatch(packageDirectory, vault)) {
    const bundle = readBundle(packageDirectory);
    changes.push({
      text: `Copy the plugins of version ${bundle.bundle.version} to ${path.join(vault, ".obsidian", "plugins")}: ${bundle.bridges.map((bridge) => bridge.id).join(", ")}`,
      run: async (save) => {
        const missing = bundle.bridges.filter((bridge) => !fs.existsSync(pluginDirectory(vault, bridge.id)));
        record.created.push(...missing.map((bridge) => bridge.id).filter((id) => !record.created.includes(id)));
        save?.();
        await installBridges(packageDirectory, vault);
      },
    });
  }

  const enabled = enabledPlugins(vault);
  const wanted = [LOCAL_REST_ID, WRITE_BRIDGE, BASES_BRIDGE, ...(enabled.includes("operon") ? [OPERON_BRIDGE] : [])];
  const added = wanted.filter((id) => !enabled.includes(id));
  if (added.length > 0) {
    changes.push({
      text: `Enable in this vault: ${added.join(", ")}`,
      run: (save) => {
        record.enabled.push(...added.filter((id) => !record.enabled.includes(id)));
        save?.();
        editEnabledPlugins(vault, (current) => [...current, ...added.filter((id) => !current.includes(id))]);
      },
    });
  }

  if (writes !== undefined) {
    const file = writeBridgeSettings(vault);
    const settings = parseJsonObject(readIfPresent(file)?.toString("utf8") ?? "", file);
    const switches = WRITE_SWITCHES;
    if (switches.some((key) => (settings[key] === true) !== writes)) {
      changes.push({
        text: `${writes ? "Allow" : "Forbid"} note edits and note creation in ${file}`,
        run: (save) => {
          record.writesBefore ??= Object.fromEntries(switches.map((key) => [key, settings[key] ?? null]));
          save?.();
          editFile(file, backupsDirectory(), (text) => switches.reduce((next, key) => setJson(next, file, [key], writes), text));
        },
      });
    }
  }
  return changes;
}
