import path from "node:path";
import { readIfPresent, writeAtomic } from "./files.js";
import { installRoot } from "./paths.js";
import { SetupStop } from "./report.js";

export type InstalledVersion = { version: string; directory: string; integrity: string; source: string };

export type VaultRecord = {
  path: string;
  practice: boolean;
  /** Plugins this installer added to the vault's enabled list. */
  enabled: string[];
  /** Plugin directories this installer created. */
  created: string[];
  /** Local REST API values before the first change; null means absent. */
  localRestBefore?: Record<string, unknown>;
  /** Write switches of the plugin before the first change; null means absent. */
  writesBefore?: Record<string, unknown>;
  /** The question Obsidian is showing, or has just had answered: to write, or to open these folders again. */
  writeRequest?: { id: string; askedAt: number; reopen?: string[] };
  /** Folders closed to the AI, from the root of the vault. Only an answer in Obsidian removes one. */
  deniedFolders?: string[];
};

export type ClientRecord = { id: string; file: string; /** Each server set by hand that was replaced, and the backup that holds it. */ replaced?: Record<string, string>; addedFile?: boolean; addedSection?: boolean };

export type InstallState = {
  schemaVersion: 1;
  stateBase: string;
  current: InstalledVersion;
  previous?: InstalledVersion;
  vault: string;
  /** `full` after the person's answer: each kind of change then keeps its own switch in Obsidian. `guarded` has a second lock nobody can open from there; an update keeps it as it is. */
  writeMode: "readonly" | "guarded" | "full";
  backendPort: number;
  vaults: VaultRecord[];
  clients: ClientRecord[];
  /** The list of closed folders changed under open AI sessions; the last line of `setup` says so, once. */
  restartNeeded?: true;
  /** Present only while an update is in flight; a crash leaves it behind. */
  pendingUpdate?: { from: InstalledVersion; worked: boolean };
  /** Written just before the server is stopped for good: see `installationGone`. */
  uninstalling?: true;
};

export const statePath = (): string => path.join(installRoot(), "install.json");

export function readState(): InstallState | undefined {
  const bytes = readIfPresent(statePath());
  if (!bytes) return undefined;
  try {
    // A removal cut in the middle: the next command decides again.
    const { uninstalling: _cut, ...state } = JSON.parse(bytes.toString("utf8")) as InstallState;
    if (state.schemaVersion === 1 && state.current?.directory && state.vault) return state;
  } catch {
    // Reported below.
  }
  throw new SetupStop(
    "STATE_INVALID",
    `${statePath()} is damaged or comes from a newer installer.`,
    "Run the command again with @latest. If it still fails, tell the user and stop.",
  );
}

export function writeState(state: InstallState): void {
  writeAtomic(statePath(), `${JSON.stringify(state, null, 2)}\n`);
}
