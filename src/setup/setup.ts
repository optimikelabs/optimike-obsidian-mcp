import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { chooseBackendPort, portTakenByAnother, SERVER_STILL_RUNNING, stopBackend } from "./backend.js";
import { CLIENT_NAMES, connectClient, detectClients, disconnectClient, foldersClosedByHand, otherServers, planClient, type ClientTarget } from "./clients.js";
import { closedFolders, closedFoldersLine, foldersOfReplaced, foldersToClose, foldersToOpen, keepClosedFolders, keptClosedFolders, openSessionsRefuse, quoted, requireClosedFolders, requireFoldersKept, withoutFolders } from "./closedFolders.js";
import { askInObsidian, vaultAllowsWrites, whatIsOpen, withdrawWriteRequest, WRITE_BRIDGE, writeBridgeSettings } from "./consent.js";
import { editFile, readIfPresent, setJson, writeAtomic } from "./files.js";
import { LOCAL_REST_ID, localRestSettingsFile, pluginDirectory } from "./localRest.js";
import * as obsidian from "./obsidian.js";
import { backupsDirectory, installRoot, launcherPath, PACKAGE_NAME, packageRoot, packageVersion, SERVER_NAME, serverEntryPath, stableNodePath, stateBase } from "./paths.js";
import { BRIDGES, bridgesMatch, editEnabledPlugins, OUR_PLUGINS, enabledPlugins, installBridges, planVault } from "./plugins.js";
import { prove } from "./proof.js";
import { EXIT, Reporter, SetupStop } from "./report.js";
import { readState, statePath, writeState, type InstalledVersion, type InstallState, type VaultRecord } from "./state.js";
import { installVersion, pruneVersions, versionIsUsable } from "./versions.js";

export type SetupOptions = {
  vault?: string;
  practice?: boolean;
  writes?: "on" | "off";
  clients?: string[];
  /** Each name is one folder: these are added to the closed ones. */
  deniedFolders?: string[];
  /** Obsidian asks the person before one of these opens. */
  reopenFolders?: string[];
  replace?: boolean;
  dryRun?: boolean;
  waitSeconds: number;
};

const starter = (what: string, call: string): string => `// Written by "optimike-obsidian-mcp setup". ${what}
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const root = path.dirname(fileURLToPath(import.meta.url));
try {
  const state = JSON.parse(readFileSync(path.join(root, "install.json"), "utf8"));
  const { ${call} } = await import(pathToFileURL(path.join(state.current.directory, "dist", "setup", "launch.js")).href);
  await ${call}(state);
} catch (error) {
  console.error("[optimike-obsidian-mcp] " + error.message);
  process.exit(1);
}
`;
const starters = (): Array<[string, string]> => [
  [launcherPath(), starter("AI applications start this file.", "launch")],
  [serverEntryPath(), starter("launch.mjs starts it when no server is running.", "launchServer")],
];

const PRACTICE_NOTES: Record<string, string> = {
  "Welcome.md": "This is a practice vault. Nothing here matters: let your AI try things.\n\nSee [[Ideas]] and [[Projects/Garden]].\n",
  "Ideas.md": "---\ntags: [ideas]\n---\n\n- Learn the names of ten trees\n- Cook one new dish a month\n",
  "Projects/Garden.md": "---\nstatus: active\n---\n\n- [ ] Draw a plan\n- [ ] Choose the plants\n\nBack to [[Welcome]].\n",
};
export const practiceVaultPath = (): string => path.join(os.homedir(), "Optimike Practice Vault");

/** A folder that was there before us is somebody's vault, whatever its name: writing needs a click there. */
function practiceVault(state: InstallState | undefined): { path: string; practice: boolean } {
  const vault = practiceVaultPath();
  return { path: vault, practice: !fs.existsSync(vault) || (state?.vaults.some((known) => known.practice && obsidian.samePath(known.path, vault)) ?? false) };
}

async function chooseVault(options: SetupOptions, state: InstallState | undefined): Promise<{ path: string; practice: boolean }> {
  if (options.practice) return practiceVault(state);
  const known = obsidian.knownVaults();
  const listed = known.map((vault, index) => `  ${index + 1}. ${vault.path}`).join("\n");
  let wanted = options.vault;
  if (!wanted && state) return { path: state.vault, practice: state.vaults.some((vault) => vault.path === state.vault && vault.practice) };
  if (!wanted && process.stdin.isTTY && process.stdout.isTTY) {
    console.log(`Vaults on this computer:\n${listed || "  (none)"}\n  P. Create a practice vault`);
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    wanted = (await prompt.question("Which one? ")).trim();
    prompt.close();
    if (/^p$/iu.test(wanted)) return practiceVault(state);
  }
  if (!wanted) {
    throw new SetupStop(
      "CHOOSE_VAULT",
      `Vaults on this computer:\n${listed || "  (none)"}`,
      'Ask the user which vault to connect, or whether they prefer a new practice vault. Then run the same command with --vault "<path>" as shown above, or with --practice.',
      EXIT.needsAnswer,
    );
  }
  const chosen = /^\d+$/u.test(wanted) ? known[Number(wanted) - 1]?.path : path.resolve(wanted);
  if (!chosen || !fs.existsSync(chosen) || !fs.statSync(chosen).isDirectory()) {
    throw new SetupStop("VAULT_NOT_FOUND", `No vault at "${wanted}".\nVaults on this computer:\n${listed || "  (none)"}`, "Ask the user for the folder of the vault, then run the command again.", EXIT.needsAnswer);
  }
  if (!fs.existsSync(path.join(chosen, ".obsidian")) && !known.some((vault) => obsidian.samePath(vault.path, chosen))) {
    throw new SetupStop("NOT_A_VAULT", `${chosen} is a folder, but Obsidian has never opened it as a vault.`, "Ask the user to check the path, or to open this folder in Obsidian once.", EXIT.needsAnswer);
  }
  return { path: chosen, practice: state?.vaults.some((vault) => vault.practice && obsidian.samePath(vault.path, chosen)) ?? false };
}

function chooseClients(options: SetupOptions): ClientTarget[] {
  const found = detectClients();
  if (!options.clients) return found;
  const unknown = options.clients.filter((id) => !CLIENT_NAMES[id]);
  if (unknown.length > 0) {
    throw new SetupStop("UNKNOWN_CLIENT", `Unknown application: ${unknown.join(", ")}.`, `Use --clients with: ${Object.keys(CLIENT_NAMES).join(", ")}.`, EXIT.needsAnswer);
  }
  const absent = options.clients.filter((id) => !found.some((target) => target.id === id));
  if (absent.length > 0) {
    throw new SetupStop("CLIENT_NOT_FOUND", `Not found on this computer: ${absent.map((id) => CLIENT_NAMES[id]).join(", ")}.`, "Ask the user to install and start that application once, or run the command without it.", EXIT.needsAnswer);
  }
  return found.filter((target) => options.clients!.includes(target.id));
}

/** Changes files of a vault while Obsidian is closed, or while its own command can reload it. */
async function withQuietObsidian(vault: string, what: string, report: Reporter, change: () => Promise<void>): Promise<void> {
  // An answer with this vault's own key is a better sign than the lock of the profile.
  const canReload = (await obsidian.restState(vault)) === "ready";
  const running = canReload || obsidian.obsidianIsRunning();
  if (running && !canReload && !report.dryRun) throw obsidian.quitRequired(what);
  if (running && !canReload) report.note("Obsidian is open: the user will have to quit it once before the real run.");
  await change();
  if (canReload) await report.change("Reload Obsidian once so that it sees these changes", () => obsidian.reloadObsidian(vault));
}

/** "Trust author" and turning community plugins on start every plugin of the list, not only ours. */
function otherPlugins(vault: string): string {
  const others = enabledPlugins(vault).filter((id) => !OUR_PLUGINS.includes(id));
  return others.length === 0 ? "" : ` Tell them first that this also starts the other plugins already listed in this vault: ${others.join(", ")}.`;
}

async function waitForVault(vault: string, seconds: number, report: Reporter): Promise<void> {
  let state = await obsidian.restState(vault);
  if (state === "closed") {
    const opened = await obsidian.openVault(vault);
    if (!opened) report.note(`Obsidian could not be opened from here. Ask the user to open the vault ${vault}.`);
    state = await obsidian.waitForRest(vault, seconds);
  }
  if (state === "ready") return;
  if (state === "other-vault") {
    throw new SetupStop(
      "WRONG_VAULT_ANSWERS",
      "Another open vault uses the same local port and answers instead of this one.",
      "Ask the user to close the other vault, then run the same command again. If no other vault is open, they quit Obsidian completely first.",
      EXIT.needsAction,
    );
  }
  throw new SetupStop(
    "WAITING_FOR_OBSIDIAN",
    `Obsidian has not started its plugins for ${vault} yet.`,
    'Ask the user to look at Obsidian with this vault open. If it asks "Do you trust the author of this vault?", they choose "Trust author and enable plugins" (the window is in the language of Obsidian). If there is no question, they open Settings, Community plugins, and turn them on.' + otherPlugins(vault) + " Then run the same command again.",
    EXIT.needsAction,
  );
}

function writeStarters(): void {
  for (const [file, text] of starters()) if (readIfPresent(file)?.toString("utf8") !== text) writeAtomic(file, text);
}

const serverCommand = (): { command: string; args: string[] } => ({ command: stableNodePath(), args: [launcherPath()] });

export async function setup(options: SetupOptions): Promise<number> {
  const report = new Reporter(options.dryRun === true);
  let state = readState();
  if (state?.pendingUpdate) state = await recoverInterruptedUpdate(state, report, options.waitSeconds);

  report.title("1. This computer");
  report.ok(`Node.js ${process.versions.node}, ${process.platform} ${process.arch}`);
  if (!obsidian.obsidianIsInstalled()) {
    throw new SetupStop("OBSIDIAN_NOT_FOUND", "Obsidian was not found on this computer.", "Ask the user to install it from https://obsidian.md/download and open it once, then run the same command again.", EXIT.needsAction);
  }
  report.ok("Obsidian found");
  const chosen = await chooseVault(options, state);
  report.ok(`Vault: ${chosen.path}${chosen.practice ? " (practice vault)" : ""}`);
  const clients = chooseClients(options);
  report.ok(`AI applications: ${clients.map((target) => CLIENT_NAMES[target.id]).join(", ") || "none found"}`);
  if (state && state.current.version !== packageVersion()) {
    throw new SetupStop("UPDATE_FIRST", `Version ${state.current.version} is installed and this command is version ${packageVersion()}.`, `Run the update command first: npx -y optimike-obsidian-mcp@latest update. If the user went back to ${state.current.version} on purpose, use optimike-obsidian-mcp@${state.current.version} instead of @latest in this command.`, EXIT.needsAnswer);
  }
  // Before the first change: a configuration we must not touch stops everything, not half of it.
  for (const target of clients) planClient(target, serverCommand(), chosen.path, options.replace === true);

  const sameVault = state !== undefined && obsidian.samePath(state.vault, chosen.path);
  const vaults = state?.vaults ?? [];
  let record = vaults.find((vault) => obsidian.samePath(vault.path, chosen.path));
  // A vault unknown to this installation may come from one that was removed.
  const before = record ? (record.deniedFolders ?? []) : keptClosedFolders(chosen.path);
  const opening = foldersToOpen(options.reopenFolders ?? [], before);
  const byHand = options.replace ? foldersOfReplaced(chosen.path, foldersClosedByHand(clients, chosen.path)) : [];
  const closing = foldersToClose(chosen.path, [...(options.deniedFolders ?? []), ...byHand], before);
  const closed = [...before, ...closing];
  requireClosedFolders(chosen.path, withoutFolders(closed, opening));
  // Before everything else: what follows may stop and wait for the person.
  if (closing.length > 0 && !(state && record)) report.ok(`To close from the first start of the server: ${quoted(closing)}`);
  else if (closing.length > 0) {
    await report.change(`Close to the AI: ${quoted(closing)}`, async () => {
      if (!state || !record) return;
      if (sameVault && openSessionsRefuse(before, closed)) state.restartNeeded = true;
      record.deniedFolders = closed;
      writeState(state);
      if (sameVault) await stopBackend(state.backendPort);
    });
  }
  if (options.deniedFolders && record?.writeRequest?.reopen && !report.dryRun) withdrawWriteRequest(record);
  if (before.length > 0) report.ok(`Already closed to the AI: ${quoted(before)}`);
  const writes = options.writes ?? (sameVault ? undefined : chosen.practice ? "on" : "off");
  // In a real vault this option only asks: the person allows it in Obsidian, once per installation.
  // Switches already on are not their answer: the vault may be copied, synced or set by hand.
  const alreadyWrites = sameVault && state!.writeMode === "full" && vaultAllowsWrites(chosen.path);
  const mustAsk = options.writes === "on" && !chosen.practice && !alreadyWrites;
  const writeMode = writes === undefined ? state!.writeMode : writes === "on" && !mustAsk ? "full" : "readonly";

  report.title("2. Server");
  let current = state?.current;
  if (versionIsUsable(current)) report.ok(`Version ${current!.version} is already installed`);
  else {
    current = await report.change(`Download version ${packageVersion()}, check its fingerprint and install it in ${installRoot()}`, installVersion);
    if (current) report.ok(`Fingerprint ${current.integrity.slice(0, 27)}... (${current.source})`);
  }

  report.title("3. Obsidian");
  if (!record) vaults.push((record = { path: chosen.path, practice: chosen.practice, enabled: [], created: [], ...(closed.length > 0 && { deniedFolders: closed }) }));
  if (chosen.practice && !fs.existsSync(chosen.path)) {
    await report.change(`Create a practice vault with ${Object.keys(PRACTICE_NOTES).length} notes in ${chosen.path}`, () => {
      for (const [name, text] of Object.entries(PRACTICE_NOTES)) writeAtomic(path.join(chosen.path, name), text, 0o644);
      fs.mkdirSync(path.join(chosen.path, ".obsidian", "plugins"), { recursive: true });
    });
  }
  const changes = await planVault(packageRoot, record, writes === undefined || options.writes === "on" && !chosen.practice ? undefined : writes === "on" ? true : bridgeSwitchedOnByUs(state, record) ? false : undefined);
  const registered = obsidian.knownVaults().some((vault) => obsidian.samePath(vault.path, chosen.path));
  if (!registered) changes.push({ text: `Add this vault to Obsidian's own list`, run: () => obsidian.registerVault(chosen.path) });

  // Saved before the vault changes: an interrupted run can still be uninstalled.
  const next: InstallState | undefined = current && {
    schemaVersion: 1,
    stateBase: stateBase(),
    ...state,
    current,
    vault: chosen.path,
    writeMode,
    backendPort: state && !(await portTakenByAnother(state.backendPort)) ? state.backendPort : await chooseBackendPort(),
    vaults,
    clients: state?.clients ?? [],
  };
  if (next && state && openSessionsRefuse(closedFolders(state), closed)) next.restartNeeded = true;
  const save = (): void => {
    if (next && !report.dryRun) writeState(next);
  };
  if (state && next && next.backendPort !== state.backendPort) report.note(`Another program uses port ${state.backendPort}: the server moves to ${next.backendPort}.`);
  if (options.writes === "off" && !report.dryRun) withdrawWriteRequest(record);
  if (mustAsk && report.dryRun) await report.change("Ask in a window of Obsidian whether the AI may edit and create notes in this vault; only the user can answer", () => undefined);
  if (opening.length > 0 && report.dryRun) await report.change(`Ask in a window of Obsidian whether to open to the AI again: ${quoted(opening)}; only the user can answer`, () => undefined);
  if (changes.length === 0) report.ok("Plugins and settings are already in place");
  else {
    await withQuietObsidian(chosen.path, "Changing the plugins of this vault", report, async () => {
      for (const change of changes) {
        await report.change(change.text, () => change.run(save));
        save();
      }
    });
  }

  report.title("4. AI applications");
  const server = serverCommand();
  const records = next?.clients ?? [];
  // The launcher exists before any application is told to start it.
  if (next && !report.dryRun) {
    const changed = state && (state.writeMode !== writeMode || !sameVault);
    writeState(next);
    writeStarters();
    if (changed) await stopBackend(next.backendPort);
  }
  for (const target of clients) {
    await connectClient(target, server, chosen.path, records, options.replace === true, report, save);
    save();
  }
  const others = otherServers(options.dryRun && options.replace ? [] : detectClients(), chosen.path);
  for (const other of others) report.note(`A server set by hand stays: ${other}`);
  if (clients.length === 0) report.note(`No known AI application. Any MCP application can start: ${JSON.stringify(server)}`);

  if (report.dryRun || !next) {
    report.result("DRY_RUN", "Nothing was changed. Show this list to the user, then run the same command without --dry-run.");
    return EXIT.done;
  }

  report.title("5. Proof");
  await waitForVault(chosen.path, options.waitSeconds, report);
  let keptClosed = false;
  if (opening.length > 0) {
    keptClosed = (await askInObsidian(record, options.waitSeconds, save, opening)) === "refused";
    if (!keptClosed) {
      record.deniedFolders = withoutFolders(record.deniedFolders ?? [], opening);
      next.restartNeeded = true;
    }
    save();
    withdrawWriteRequest(record);
    save();
    if (keptClosed) {
      report.note("The user kept these folders closed");
      requireClosedFolders(chosen.path, closed);
    } else {
      report.ok(`The user opened to the AI again: ${quoted(opening)}`);
      await stopBackend(next.backendPort);
    }
  }
  let refused = false;
  if (mustAsk) {
    refused = (await askInObsidian(record, options.waitSeconds, save)) === "refused";
    if (!refused) next.writeMode = "full";
    // Saved before the request goes: a run cut here does not ask again.
    save();
    withdrawWriteRequest(record);
    save();
    if (refused) report.note("The user kept this vault read-only");
    else {
      report.ok("The user allowed writing in Obsidian");
      await stopBackend(next.backendPort);
    }
  } else if (options.writes === "on" && record.writeRequest) {
    withdrawWriteRequest(record);
    save();
  }
  for (const proof of await prove(next, true, options.waitSeconds)) report.ok(proof);
  // An open application may have saved its settings over ours meanwhile: check, and write again if needed.
  for (const target of clients) await connectClient(target, server, chosen.path, records, false, report);
  pruneVersions([next.current, ...(next.previous ? [next.previous] : [])]);
  report.result(
    keptClosed ? "FOLDERS_KEPT_CLOSED" : refused ? "INSTALLED_READ_ONLY" : "INSTALLED",
    (next.restartNeeded
      ? "Tell the user to restart their AI applications now, this one included: the list of closed folders changed, and the sessions already open refuse every tool of this server until then. "
      : `Tell the user: ${clients.map((target) => CLIENT_NAMES[target.id]).join(" and ") || "the AI application"} must be restarted once to see the server "${SERVER_NAME}". `) +
      "Until that restart, a session open with a server set by hand keeps it, and its rights. " +
      (refused
        ? "Writing was not allowed in Obsidian: the AI can read this vault and cannot change it. Respect this answer: do not ask again, and do not turn writing on another way."
        : next.writeMode === "readonly"
        ? "The AI can read this vault and cannot change it. If the user wants note edits and creation later: npx -y optimike-obsidian-mcp@latest setup --writes on. Obsidian then asks them."
        : whatIsOpen(chosen.path, next.writeMode)) +
      closedFoldersLine(closedFolders(next)) +
      (others.length > 0 ? ` A server set by hand stays beside this one: ${others.join("; ")}. It keeps its own rights: the closed folders, the read-only mode and the updates of this command do not apply to it. Ask the user whether they want to remove it.` : "") +
      (keptClosed ? " The user chose to keep them closed: respect this answer, do not ask again." : ""),
  );
  if (next.restartNeeded) {
    delete next.restartNeeded;
    save();
  }
  return EXIT.done;
}

/** Only switches this installer turned on are turned off again. */
function bridgeSwitchedOnByUs(state: InstallState | undefined, record: VaultRecord): boolean {
  return record.writesBefore !== undefined || (state !== undefined && state.writeMode !== "readonly" && obsidian.samePath(state.vault, record.path));
}

/** Runs `target`, server and plugins together, and checks it. Nothing is final before the check. */
async function switchTo(state: InstallState, target: InstalledVersion, seconds: number, check = true): Promise<string[]> {
  const next: InstallState = { ...state, current: target };
  writeState(next);
  writeStarters();
  // The state first: an open AI session restarts the server at once, and must find the new version.
  // The plugins after: a server that does not stop leaves them as they were.
  await stopBackend(state.backendPort);
  let replaced = false;
  for (const vault of state.vaults.filter((candidate) => fs.existsSync(candidate.path))) {
    if (bridgesMatch(target.directory, vault.path)) continue;
    await installBridges(target.directory, vault.path);
    replaced = true;
  }
  if (replaced && (await obsidian.restState(state.vault)) === "ready") await obsidian.reloadObsidian(state.vault);
  if (!check) return [];
  await waitForVault(state.vault, seconds, new Reporter(false));
  return prove(next, false, seconds);
}

/** The pending mark is removed last: a run stopped anywhere before is recovered by the next one. */
function finish(state: InstallState, current: InstalledVersion, previous: InstalledVersion | undefined): InstallState {
  const { pendingUpdate: _done, previous: _old, ...rest } = state;
  const finished: InstallState = { ...rest, current, ...(previous ? { previous } : {}) };
  writeState(finished);
  return finished;
}

async function recoverInterruptedUpdate(state: InstallState, report: Reporter, seconds: number): Promise<InstallState> {
  const { from, worked } = state.pendingUpdate!;
  if (report.dryRun) {
    report.note("An update was interrupted. The real run first puts the previous version back.");
    return state;
  }
  // A version that already failed before the update must not block the update that repairs it.
  await switchTo(state, from, seconds, worked !== false);
  report.ok(`An update was interrupted: version ${from.version} is back${worked === false ? "" : " and checked"}`);
  return finish(state, from, state.previous?.directory === from.directory ? undefined : state.previous);
}

/** An update or a rollback must be able to start its server. */
async function onFreePort(state: InstallState, report: Reporter): Promise<InstallState> {
  if (report.dryRun || !(await portTakenByAnother(state.backendPort))) return state;
  const moved = { ...state, backendPort: await chooseBackendPort() };
  writeState(moved);
  report.note(`Another program uses port ${state.backendPort}: the server moves to ${moved.backendPort}.`);
  return moved;
}

function requireState(): InstallState {
  const state = readState();
  if (state) return state;
  throw new SetupStop("NOT_INSTALLED", "Optimike Obsidian MCP was not installed by this command on this computer.", "Run the guide command to install it: npx -y optimike-obsidian-mcp@latest guide", EXIT.needsAnswer);
}

export async function update(options: SetupOptions): Promise<number> {
  const report = new Reporter(options.dryRun === true);
  let state = await onFreePort(requireState(), report);
  if (state.pendingUpdate) state = await recoverInterruptedUpdate(state, report, options.waitSeconds);
  requireClosedFolders(state.vault, closedFolders(state));
  const wanted = packageVersion();
  const vaults = state.vaults.filter((vault) => fs.existsSync(vault.path));
  report.title(`Update ${state.current.version} -> ${wanted}`);
  if (state.current.version === wanted && versionIsUsable(state.current) && vaults.every((vault) => bridgesMatch(packageRoot, vault.path))) {
    if (!report.dryRun) {
      await waitForVault(state.vault, options.waitSeconds, report);
      for (const proof of await prove(state, false, options.waitSeconds)) report.ok(proof);
    }
    report.result("UP_TO_DATE", `Version ${wanted} is already installed, server and plugins.${closedFoldersLine(closedFolders(state))}`);
    return EXIT.done;
  }
  if (report.dryRun) {
    for (const text of [
      `Download version ${wanted}, check its fingerprint and install it beside ${state.current.version}`,
      ...vaults.map((vault) => `Replace the plugins in ${vault.path} (backup kept, settings untouched)`),
      "Stop the running server, reload Obsidian once, start the new server and check it",
      `Come back to ${state.current.version} on its own if the check fails`,
    ]) await report.change(text, () => undefined);
    report.result("DRY_RUN", "Nothing was changed. AI application settings are not touched by an update.");
    return EXIT.done;
  }

  await waitForVault(state.vault, options.waitSeconds, report);
  // A version that already fails must not block the update that repairs it.
  const reason = await prove(state, false, options.waitSeconds).then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error));
  const worked = reason === undefined;
  if (worked) report.ok(`Version ${state.current.version} works`);
  else report.note(`Version ${state.current.version} does not pass its own check: ${reason} The update may repair it.`);
  const next = (await report.change(`Download version ${wanted} and check its fingerprint`, installVersion))!;

  const outcome = await change(state, next, worked, options.waitSeconds, report);
  if (outcome === "done") {
    report.result("UPDATED", `Version ${wanted} is running, server and plugins. AI sessions already open pause for a moment, then keep working; restart them to see new tools. The previous version is kept: "rollback" puts it back.${closedFoldersLine(closedFolders(state))}`);
    return EXIT.done;
  }
  report.result("ROLLED_BACK", `Version ${state.current.version} is back, server and plugins${worked ? ", and works" : ""}. Tell the user the update did not succeed and show them the reason.`);
  return EXIT.rolledBack;
}

const stillRunning = (error: unknown): boolean => error instanceof SetupStop && error.code === SERVER_STILL_RUNNING;

/** Moves to another version, or comes back on its own when the check fails. */
async function change(state: InstallState, next: InstalledVersion, worked: boolean, seconds: number, report: Reporter): Promise<"done" | "undone"> {
  const from = state.current;
  const working: InstallState = { ...state, pendingUpdate: { from, worked } };
  writeState(working);
  try {
    for (const proof of await switchTo(working, next, seconds)) report.ok(proof);
    finish(working, next, from);
    pruneVersions([next, from]);
    return "done";
  } catch (error) {
    if (stillRunning(error)) {
      // The version is not at fault. As before when no plugin changed; otherwise the next run first goes back.
      if (state.vaults.every((vault) => !fs.existsSync(vault.path) || bridgesMatch(from.directory, vault.path))) writeState(state);
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    report.note(`Version ${next.version} did not pass the check: ${reason}`);
    try {
      await switchTo(working, from, seconds, worked);
    } catch (rollbackError) {
      if (stillRunning(rollbackError)) throw rollbackError;
      throw new SetupStop(
        "ROLLBACK_INCOMPLETE",
        `Going back to ${from.version} stopped: ${(rollbackError as Error).message}`,
        "Make sure Obsidian is open on the vault, then run the same command again: it first finishes going back. If it fails twice, tell the user and stop.",
      );
    }
    finish(working, from, state.previous);
    pruneVersions([from, ...(state.previous ? [state.previous] : [])]);
    return "undone";
  }
}

export async function rollback(options: SetupOptions): Promise<number> {
  const report = new Reporter(options.dryRun === true);
  const state = await onFreePort(requireState(), report);
  const target = state.pendingUpdate?.from ?? state.previous;
  if (!target || !versionIsUsable(target)) {
    throw new SetupStop("NO_PREVIOUS_VERSION", "No previous version is kept on this computer.", "Tell the user. Nothing was changed.");
  }
  requireFoldersKept(state, target);
  requireClosedFolders(state.vault, closedFolders(state));
  report.title(state.pendingUpdate ? `Finish going back to ${target.version}` : `Back from ${state.current.version} to ${target.version}`);
  if (report.dryRun) {
    await report.change("Stop the server, put the previous server and plugins back, reload Obsidian once and check", () => undefined);
    report.result("DRY_RUN", "Nothing was changed.");
    return EXIT.done;
  }
  // The other version may not know this question: it would stay in the vault for nobody.
  for (const record of state.vaults) withdrawWriteRequest(record);
  if (state.pendingUpdate) await recoverInterruptedUpdate(state, report, options.waitSeconds);
  else {
    await waitForVault(state.vault, options.waitSeconds, report);
    if ((await change(state, target, false, options.waitSeconds, report)) === "undone") {
      report.result("ROLLED_BACK", `Version ${target.version} does not pass the check either: version ${state.current.version} stays in place.`);
      return EXIT.rolledBack;
    }
  }
  report.result("ROLLED_BACK", `Version ${target.version} is running again.${closedFoldersLine(closedFolders(state))}`);
  return EXIT.done;
}

export async function uninstall(options: SetupOptions): Promise<number> {
  const report = new Reporter(options.dryRun === true);
  const state = requireState();
  report.title("Uninstall");
  let replacedPlugins = false;
  for (const record of state.vaults.filter((vault) => fs.existsSync(vault.path))) {
    const names = record.enabled.join(", ") || "none";
    // Vaults that are not open need no reload; the open one is reloaded by its own command.
    const isOpen = (await obsidian.restState(record.path)) === "ready";
    if (obsidian.obsidianIsRunning() && !isOpen && !report.dryRun) throw obsidian.quitRequired("Removing the plugins");
    await report.change(`In ${record.path}: disable what setup enabled (${names}), delete the plugin folders it created, put Local REST API settings back`, async () => {
      const settings = isOpen ? readRest(record.path) : undefined;
      editEnabledPlugins(record.path, (current) => current.filter((id) => !record.enabled.includes(id)));
      withdrawWriteRequest(record);
      const restore = (file: string, before: Record<string, unknown> | undefined): void => {
        if (!before || !fs.existsSync(file)) return;
        editFile(file, undefined, (text) => Object.entries(before).reduce((next, [key, value]) => setJson(next, file, [key], value ?? undefined), text));
      };
      if (!record.created.includes(WRITE_BRIDGE)) restore(writeBridgeSettings(record.path), record.writesBefore);
      if (!record.created.includes(LOCAL_REST_ID)) restore(localRestSettingsFile(record.path), record.localRestBefore);
      if (settings) await reloadWith(settings);
      replacedPlugins ||= BRIDGES.some((id) => !record.created.includes(id) && fs.existsSync(pluginDirectory(record.path, id)));
      for (const id of record.created) fs.rmSync(pluginDirectory(record.path, id), { recursive: true, force: true });
      record.enabled = [];
      record.created = [];
      delete record.localRestBefore;
      delete record.writesBefore;
      writeState(state);
    });
  }
  for (const client of [...state.clients]) {
    await report.change(`Remove the server "${SERVER_NAME}" from ${CLIENT_NAMES[client.id]}: ${client.file}`, () => {
      disconnectClient(client);
      state.clients = state.clients.filter((candidate) => candidate !== client);
      writeState(state);
    });
  }
  await report.change(`Stop the server and delete ${installRoot()}`, async () => {
    // Read by the AI sessions still open: none may start the server again while it stops.
    writeState({ ...state, uninstalling: true });
    try {
      await stopBackend(state.backendPort);
    } catch (error) {
      writeState(state);
      throw error;
    }
    if (keepClosedFolders(state.vaults)) report.note("The names of the closed folders are kept: they stay closed if this command connects the vault again.");
    const replaced = path.join(installRoot(), "bridge-backups");
    if (replacedPlugins && fs.existsSync(replaced)) {
      // The only copy of the plugin files a manual installation had.
      const kept = path.join(stateBase(), PACKAGE_NAME, `bridge-backups-${Date.now()}`);
      fs.renameSync(replaced, kept);
      report.note(`Plugins that were there before setup keep their new version. Their old files are in ${kept}.`);
    }
    try {
      fs.rmSync(installRoot(), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {
      fs.rmSync(statePath(), { force: true });
      report.note(`Some files are still used by an open AI application. Close it, then delete ${installRoot()}.`);
    }
  });
  report.note(`Kept on purpose: your notes, and the history of verified writes in ${path.dirname(installRoot())}.`);
  for (const record of state.vaults.filter((vault) => vault.practice)) report.note(`The practice vault ${record.path} is yours to keep or delete.`);
  report.result(report.dryRun ? "DRY_RUN" : "UNINSTALLED", report.dryRun ? "Nothing was changed." : "Tell the user to restart their AI application.");
  return EXIT.done;
}

type RestAddress = { port: number; key: string };

function readRest(vault: string): RestAddress | undefined {
  const text = readIfPresent(localRestSettingsFile(vault))?.toString("utf8");
  const settings = text ? (JSON.parse(text) as { insecurePort?: number; apiKey?: string }) : {};
  return settings.apiKey ? { port: settings.insecurePort ?? 27123, key: settings.apiKey } : undefined;
}

/** The settings on disk may already say "HTTP off": use the address read before the change. */
async function reloadWith({ port, key }: RestAddress): Promise<void> {
  for (const command of ["editor:save-file", "app:reload"]) {
    await fetch(`http://127.0.0.1:${port}/commands/${command}/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(3000),
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
