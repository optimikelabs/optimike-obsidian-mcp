import fs from "node:fs";
import path from "node:path";
import { editFile, parseJsonObject, readIfPresent, setJson } from "./files.js";
import { backupsDirectory, claudeCodeConfig, claudeDesktopDirectories, codexDirectory, launcherPath, onPath, SERVER_NAME } from "./paths.js";
import { samePath } from "./obsidian.js";
import { SetupStop, type Reporter } from "./report.js";
import type { ClientRecord } from "./state.js";

export const CLIENT_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "claude-desktop": "Claude Desktop",
};

export type ClientTarget = { id: string; file: string };
export type ServerCommand = { command: string; args: string[] };

/** Applications present on this profile. Presence is a directory or a command, never a guess. */
export function detectClients(): ClientTarget[] {
  const targets: ClientTarget[] = [];
  const code = claudeCodeConfig();
  if (fs.existsSync(code) || onPath("claude")) targets.push({ id: "claude-code", file: code });
  if (fs.existsSync(codexDirectory()) || onPath("codex")) {
    targets.push({ id: "codex", file: path.join(codexDirectory(), "config.toml") });
  }
  for (const directory of claudeDesktopDirectories()) {
    if (fs.existsSync(directory)) targets.push({ id: "claude-desktop", file: path.join(directory, "claude_desktop_config.json") });
  }
  return targets;
}

const START = `# >>> ${SERVER_NAME}: added by "optimike-obsidian-mcp setup", removed by "uninstall"`;
const END = `# <<< ${SERVER_NAME}`;
const escaped = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const MANAGED = new RegExp(`\\r?\\n?${escaped(START)}[\\s\\S]*?${escaped(END)}(?:\\r?\\n)?`, "u");

/** The names the documentation gave to a server set by hand: Getting started, then the README. */
const MANUAL_NAMES = [SERVER_NAME, `${SERVER_NAME}-mcp-stdio`];

/**
 * Every TOML spelling of our key, and the name of the README.
 * A second definition of one table would stop Codex from starting.
 */
const CODEX_ENTRY = new RegExp(`(?:^|[\\s.\\["'{,])${SERVER_NAME}(?:-mcp-stdio)?["']?\\s*[=.\\]]`, "u");

/** Our block goes at the very end: every existing byte stays where it was. */
export function addCodexBlock(text: string, file: string, server: ServerCommand, vault: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const rest = removeCodexBlock(text);
  const { text: here, lost } = codexByHand(rest, vault);
  if (CODEX_ENTRY.test(here)) throw existingEntry(file, lost);
  if (/^\s*mcp_servers\s*=/mu.test(rest)) {
    throw new SetupStop(
      "CONFIG_UNSUPPORTED",
      `${file} declares its MCP servers on one line, which this installer does not edit. It was left untouched.`,
      "Show the user the [mcp_servers] block printed by --dry-run and ask whether you may add it by hand.",
    );
  }
  const block = [
    START,
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${JSON.stringify(server.command)}`,
    `args = [${server.args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
    "startup_timeout_sec = 60",
    END,
  ].join(eol);
  if (text.includes(`${block}${eol}`)) return text;
  return `${rest}${rest === "" ? "" : eol}${block}${eol}`;
}

export function removeCodexBlock(text: string): string {
  return text.replace(MANAGED, (match: string, offset: number) => {
    const before = text.slice(0, offset);
    const followed = offset + match.length < text.length;
    // The newline added in front may be the only one left between two lines.
    return followed && before !== "" && !before.endsWith("\n") ? "\n" : "";
  });
}

/** The file without the README's server of another vault, and the other vault of a server that has our name. Any spelling not read here counts as this vault. */
function codexByHand(text: string, vault: string): { text: string; lost?: string } {
  const tables = text.replaceAll(/^\s*#.*$/gmu, "").split(/^(?=[ \t]*\[)/mu);
  const [ours, readme] = MANUAL_NAMES.map((name) => {
    const own = tables.filter((table) => new RegExp(`^\\s*\\[mcp_servers\\.["']?${name}["']?[.\\]]`, "u").test(table));
    const [, basic, literal] = /(?:^|[{,])\s*OBSIDIAN_VAULT\s*=\s*(?:"([^"]*)"|'([^']*)')/mu.exec(own.join("")) ?? [];
    return { own, other: otherVault({ env: { OBSIDIAN_VAULT: literal ?? basic?.replaceAll("\\\\", "\\") } }, vault) };
  });
  return { text: tables.filter((table) => !readme!.other || !readme!.own.includes(table)).join(""), lost: ours!.other };
}

function existingEntry(file: string, lost?: string): SetupStop {
  return new SetupStop(
    "EXISTING_ENTRY",
    `${file} already has a server named ${SERVER_NAME} (or ${SERVER_NAME}-mcp-stdio) that this installer did not write.${lost ? ` It connects another vault: ${lost}.` : ""} It was left untouched.`,
    (lost ? `Tell the user first: once this entry is replaced or removed, this application no longer reaches ${lost}, until the old entry is put back. ` : "") +
      "Tell the user it probably comes from a manual installation. For a JSON file, with their agreement, run the same command with --replace: the old entry is kept and uninstall puts it back. For Codex, ask them to remove that block first; if it sets OBSIDIAN_DENIED_FOLDERS, give the same folders with --denied-folders. The settings of the plugins in Obsidian stay as they are.",
    2,
  );
}

const isOurs = (entry: unknown): boolean => JSON.stringify(entry ?? "").includes(JSON.stringify(launcherPath()).slice(1, -1));

type Servers = Record<string, { env?: Record<string, unknown> } | undefined>;
const serversOf = (holder: unknown): Servers => ((holder as { mcpServers?: Servers } | undefined)?.mcpServers ?? {});
/** The vault of this entry when it is another one. An entry that does not say counts as this vault. */
const otherVault = (entry: Servers[string], vault: string): string | undefined => {
  const own = entry?.env?.OBSIDIAN_VAULT;
  return typeof own === "string" && own.trim() !== "" && !own.includes("${") && !samePath(own, vault) ? own : undefined;
};
/** What stands in our place: our name whatever its vault, the README's name for this vault only. */
const setByHand = (servers: Servers, vault: string): string[] =>
  MANUAL_NAMES.filter((name) => servers[name] !== undefined && !isOurs(servers[name]) && (name === SERVER_NAME || !otherVault(servers[name], vault)));

/** Replacing a server must not open the folders it closes: what each entry to replace says of this vault. */
export function foldersClosedByHand(targets: readonly ClientTarget[], vault: string): string[] {
  return targets.filter(({ id }) => id !== "codex").flatMap(({ file }) => {
    const servers = serversOf(parseJsonObject(readIfPresent(file)?.toString("utf8") ?? "", file));
    return setByHand(servers, vault).filter((name) => !otherVault(servers[name], vault)).map((name) => String(servers[name]?.env?.OBSIDIAN_DENIED_FOLDERS ?? "")).filter((value) => value.trim());
  });
}

const RUNS_OUR_SERVER = /stdio-proxy\.js|optimike-obsidian-mcp[^"'\n]*index\.js/u;

/** Servers set by hand for this vault that this command leaves: another name, or a project of Claude Code, whose own entry wins there. */
export function otherServers(targets: readonly ClientTarget[], vault: string): string[] {
  const found: string[] = [];
  const read = (file: string): Record<string, unknown> => {
    try {
      return parseJsonObject(readIfPresent(file)?.toString("utf8") ?? "", file);
    } catch {
      return {}; // Only looked at: not ours to judge.
    }
  };
  const look = (holder: unknown, where: string): void => {
    for (const [name, entry] of Object.entries(serversOf(holder))) {
      if (isOurs(entry) || otherVault(entry, vault)) continue;
      if (MANUAL_NAMES.includes(name) || RUNS_OUR_SERVER.test(JSON.stringify(entry))) found.push(`"${name}" in ${where}`);
    }
  };
  for (const { id, file } of targets) {
    if (id === "codex") {
      const { text } = codexByHand(removeCodexBlock(readIfPresent(file)?.toString("utf8") ?? ""), vault);
      if (RUNS_OUR_SERVER.test(text)) found.push(file);
      continue;
    }
    const settings = read(file);
    look(settings, file);
    if (id !== "claude-code") continue;
    for (const [directory, project] of Object.entries((settings.projects ?? {}) as Record<string, unknown>)) {
      look(project, `${file}, project ${directory}`);
      look(read(path.join(directory, ".mcp.json")), path.join(directory, ".mcp.json"));
    }
  }
  return found;
}

type ClientEdit = { text: string; edit: (current: string) => string };

/** Throws when this configuration cannot be edited. Setup asks before it changes anything. */
export function planClient(target: ClientTarget, server: ServerCommand, vault: string, replace: boolean): ClientEdit {
  const text = readIfPresent(target.file)?.toString("utf8") ?? "";
  let edit: (current: string) => string;
  if (target.id === "codex") {
    edit = (current) => addCodexBlock(current, target.file, server, vault);
  } else {
    const now = serversOf(parseJsonObject(text, target.file));
    const inPlace = setByHand(now, vault);
    if (inPlace.length > 0 && !replace) throw existingEntry(target.file, inPlace.includes(SERVER_NAME) ? otherVault(now[SERVER_NAME], vault) : undefined);
    const value = target.id === "claude-code" ? { type: "stdio", ...server } : server;
    edit = (current) => {
      const servers = serversOf(parseJsonObject(current, target.file));
      const next = JSON.stringify(servers[SERVER_NAME]) === JSON.stringify(value) ? current : setJson(current, target.file, ["mcpServers", SERVER_NAME], value);
      return setByHand(servers, vault).filter((name) => name !== SERVER_NAME).reduce((left, name) => setJson(left, target.file, ["mcpServers", name], undefined), next);
    };
  }
  edit(text);
  return { text, edit };
}

export async function connectClient(
  target: ClientTarget,
  server: ServerCommand,
  vault: string,
  records: ClientRecord[],
  replace: boolean,
  report: Reporter,
  save: () => void = () => undefined,
): Promise<void> {
  const { text, edit } = planClient(target, server, vault, replace);
  let record = records.find((candidate) => candidate.file === target.file);
  const name = CLIENT_NAMES[target.id]!;
  if (edit(text) === text) {
    // Our own entry, but the record of it was lost: uninstall must still find it.
    if (!record && !report.dryRun) records.push({ ...target, addedFile: false, addedSection: false });
    report.ok(`${name} already starts this server (${target.file})`);
  } else {
    await report.change(`Add the server "${SERVER_NAME}" to ${name}: ${target.file} (a backup is kept, nothing else changes)`, () => {
      editFile(target.file, backupsDirectory(), edit, (backup) => {
        if (!record) {
          record = { ...target, addedFile: text === "", addedSection: target.id !== "codex" && !("mcpServers" in parseJsonObject(text, target.file)) };
          records.push(record);
        }
        if (backup && target.id !== "codex") {
          for (const name of setByHand(serversOf(parseJsonObject(fs.readFileSync(backup, "utf8"), backup)), vault)) record.replaced = { ...record.replaced, [name]: backup };
        }
        save();
      });
    });
  }
}

export function disconnectClient(record: ClientRecord): boolean {
  const bytes = readIfPresent(record.file);
  if (!bytes) return false;
  const removeWhenEmpty = (changed: boolean): boolean => {
    const left = readIfPresent(record.file)?.toString("utf8").trim();
    if (changed && record.addedFile && (left === "" || left === "{}")) fs.rmSync(record.file);
    return changed;
  };
  if (record.id === "codex") {
    return removeWhenEmpty(editFile(record.file, backupsDirectory(), removeCodexBlock).changed);
  }
  const replaced = Object.fromEntries(Object.entries(record.replaced ?? {}).map(([name, backup]) => [name, serversOf(parseJsonObject(readIfPresent(backup)?.toString("utf8") ?? "", backup))[name]]));
  const previous = replaced[SERVER_NAME];
  const others = Object.keys(replaced).filter((name) => name !== SERVER_NAME);
  const { changed } = editFile(record.file, backupsDirectory(), (text) => {
    const servers = serversOf(parseJsonObject(text, record.file));
    // An entry the user has rewritten since is theirs.
    if (!isOurs(servers[SERVER_NAME])) return text;
    const alone = record.addedSection && previous === undefined && Object.keys(servers).length === 1;
    const without = setJson(text, record.file, alone ? ["mcpServers"] : ["mcpServers", SERVER_NAME], previous);
    return others.filter((name) => servers[name] === undefined).reduce((next, name) => setJson(next, record.file, ["mcpServers", name], replaced[name]), without);
  });
  return removeWhenEmpty(changed);
}
