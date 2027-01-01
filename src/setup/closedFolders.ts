/**
 * Vault folders closed to the AI, kept by the installation and given to the server at each start.
 * The server applies them, and its own code says here which names are right.
 * Closing takes effect at once; opening again needs the person's click in Obsidian.
 */
import fs from "node:fs";
import path from "node:path";
import { checkDeniedFolders, DeniedFoldersSettingError, sameDeniedFolder } from "../services/deniedFolders.js";
import { readIfPresent, writeAtomic } from "./files.js";
import { samePath } from "./obsidian.js";
import { installRoot } from "./paths.js";
import { EXIT, SetupStop } from "./report.js";
import type { InstalledVersion, InstallState, VaultRecord } from "./state.js";

export const quoted = (folders: readonly string[]): string => folders.map((folder) => JSON.stringify(folder)).join(", ");
const includes = (folders: readonly string[], wanted: string): boolean => folders.some((folder) => sameDeniedFolder(folder, wanted));
const merged = (folders: readonly string[]): string[] => folders.filter((folder, index) => !includes(folders.slice(0, index), folder));
/** What the server says, without the name of a variable the person never typed. */
const reason = (error: DeniedFoldersSettingError): string => error.guidance.replace(/^OBSIDIAN_DENIED_FOLDERS: /u, "");

export const closedFolders = (state: InstallState): string[] => state.vaults.find((vault) => samePath(vault.path, state.vault))?.deniedFolders ?? [];

/** An inherited setting only adds folders. A doubtful one stops the start, as it stops the server. */
export function startingClosedFolders(state: InstallState): string[] {
  const inherited = process.env.OBSIDIAN_DENIED_FOLDERS;
  return merged([...closedFolders(state), ...(inherited?.trim() ? checkDeniedFolders(inherited, state.vault).names : [])]);
}

/** The names as the disk writes them, without those already closed. A name that closes nothing stops everything. */
export function foldersToClose(vault: string, wanted: readonly string[], closed: readonly string[]): string[] {
  const found = wanted.map((name) => {
    try {
      if (!fs.existsSync(vault)) throw new DeniedFoldersSettingError("this vault does not exist yet. Create it first, then close its folders.");
      return checkDeniedFolders(JSON.stringify([name]), vault).spellings[0]!;
    } catch (error) {
      if (!(error instanceof DeniedFoldersSettingError)) throw error;
      throw new SetupStop(
        "DENIED_FOLDER_INVALID",
        `This folder cannot be closed: ${reason(error)}\nNothing was changed: no folder of this command is closed.`,
        "Ask the user for the exact name, written from the root of the vault, then run the same command again. Give --denied-folders once per folder, each name in quotes. Until then, tell them that this folder is not closed.",
        EXIT.needsAnswer,
      );
    }
  });
  return merged(found).filter((folder) => !includes(closed, folder));
}

/** The folders a server set by hand closes, before this installation takes its place. */
export function foldersOfReplaced(vault: string, settings: readonly string[]): string[] {
  return settings.flatMap((setting) => {
    try {
      return checkDeniedFolders(setting, vault).spellings;
    } catch (error) {
      if (!(error instanceof DeniedFoldersSettingError)) throw error;
      throw new SetupStop(
        "DENIED_FOLDER_INVALID",
        `The server to replace closes folders, and its list is not right: ${reason(error)}\nNothing was changed.`,
        "Ask the user which folders they want closed. They correct or remove OBSIDIAN_DENIED_FOLDERS in that entry themselves, then run the same command again with --denied-folders.",
        EXIT.needsAnswer,
      );
    }
  });
}

export function foldersToOpen(wanted: readonly string[], closed: readonly string[]): string[] {
  const unknown = wanted.filter((name) => !includes(closed, name));
  if (unknown.length > 0) {
    throw new SetupStop(
      "FOLDER_NOT_CLOSED",
      `Not in the list of closed folders: ${quoted(unknown)}. Closed: ${quoted(closed) || "none"}.`,
      "A folder inside a closed one opens only with it. Ask the user which folder of the list to open again, then run the command with its name.",
      EXIT.needsAnswer,
    );
  }
  return closed.filter((folder) => includes(wanted, folder));
}

export const withoutFolders = (folders: readonly string[], removed: readonly string[]): string[] => folders.filter((folder) => !includes(removed, folder));

/** A session keeps the list it started with. It refuses every tool once the server applies another one, unless it had none. */
export const openSessionsRefuse = (before: readonly string[], after: readonly string[]): boolean =>
  before.length > 0 && (before.length !== after.length || before.some((folder) => !includes(after, folder)));

/** The server refuses the whole vault then: say it before a check that would blame a version. */
export function requireClosedFolders(vault: string, closed: readonly string[]): void {
  const missing = closed.filter((folder) => {
    try {
      return !checkDeniedFolders(JSON.stringify([folder]), vault);
    } catch {
      return true;
    }
  });
  if (missing.length === 0) return;
  throw new SetupStop(
    "DENIED_FOLDER_MISSING",
    `A closed folder was renamed, moved or deleted: ${quoted(missing)}. The AI cannot use this vault until this is settled, because the server no longer knows which notes to protect.`,
    'Ask the user what happened. Either they give the folder its name back, or run: npx -y optimike-obsidian-mcp@latest setup --denied-folders "<new name>" --reopen-folders "<old name>" (the second option alone if the folder is gone). Obsidian then asks them.',
    EXIT.needsAnswer,
  );
}

/** A version without this module would start its server with every folder open. */
export function requireFoldersKept(state: InstallState, target: InstalledVersion): void {
  const closed = state.vaults.flatMap((vault) => vault.deniedFolders ?? []);
  if (closed.length === 0 || fs.existsSync(path.join(target.directory, "dist", "setup", "closedFolders.js"))) return;
  throw new SetupStop(
    "ROLLBACK_WOULD_OPEN_FOLDERS",
    `Version ${target.version} does not know closed folders: it would show the AI ${quoted(closed)}. Nothing was changed, version ${state.current.version} stays in place.`,
    "Tell the user. To go back all the same, they first open these folders again: npx -y optimike-obsidian-mcp@latest setup --reopen-folders \"<folder>\", and answer in Obsidian.",
    EXIT.needsAnswer,
  );
}

/** Beside the journals, out of the installation: removing it then installing again must not open a folder. */
const keptFile = (): string => path.join(path.dirname(installRoot()), "closed-folders.json");
type Kept = { path: string; folders: string[] };

function readKept(): Kept[] {
  const bytes = readIfPresent(keptFile());
  if (!bytes) return [];
  try {
    const { vaults } = JSON.parse(bytes.toString("utf8")) as { vaults: Kept[] };
    if (vaults.every((vault) => typeof vault.path === "string" && vault.folders.every((folder) => typeof folder === "string"))) return vaults;
  } catch {
    // Reported below.
  }
  throw new SetupStop("CLOSED_FOLDERS_UNREADABLE", `${keptFile()} is damaged: it holds the folders closed to the AI before the last removal.`, "Ask the user which folders they had closed. They delete this file themselves, then the command closes those folders again with --denied-folders.", EXIT.needsAnswer);
}

export const keptClosedFolders = (vault: string): string[] => readKept().find((kept) => samePath(kept.path, vault))?.folders ?? [];

/** Returns whether something is kept. */
export function keepClosedFolders(records: readonly VaultRecord[]): boolean {
  const others = readKept().filter((kept) => !records.some((record) => samePath(record.path, kept.path)));
  const vaults = [...others, ...records.flatMap((record) => (record.deniedFolders?.length ? [{ path: record.path, folders: record.deniedFolders }] : []))];
  if (vaults.length > 0) writeAtomic(keptFile(), `${JSON.stringify({ schemaVersion: 1, vaults }, null, 2)}\n`);
  else fs.rmSync(keptFile(), { force: true });
  return vaults.length > 0;
}

export const closedFoldersLine = (closed: readonly string[]): string =>
  closed.length === 0
    ? ""
    : ` Closed to the AI: ${quoted(closed)}. The tools of this server do not show the notes of these folders and do not write in them. The AI can still check a title or a link it guesses, or read these notes through another access to the disk. Meanwhile Bases cannot be queried.`;
