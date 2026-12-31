import fs from "node:fs";
import path from "node:path";
import { editFile, parseJsonObject, readIfPresent, setJson } from "./files.js";
import { backupsDirectory, claudeCodeConfig, claudeDesktopDirectories, codexDirectory, launcherPath, onPath, SERVER_NAME } from "./paths.js";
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

/**
 * Every TOML spelling of our key, and the name the README gave until 4.1.0.
 * A second definition of one table would stop Codex from starting.
 */
const CODEX_ENTRY = new RegExp(`(?:^|[\\s.\\["'{,])${SERVER_NAME}(?:-mcp-stdio)?["']?\\s*[=.\\]]`, "u");

/** Our block goes at the very end: every existing byte stays where it was. */
export function addCodexBlock(text: string, file: string, server: ServerCommand): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const rest = removeCodexBlock(text);
  if (CODEX_ENTRY.test(rest.replaceAll(/^\s*#.*$/gmu, ""))) throw existingEntry(file);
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

function existingEntry(file: string): SetupStop {
  return new SetupStop(
    "EXISTING_ENTRY",
    `${file} already has a server named ${SERVER_NAME} (or ${SERVER_NAME}-mcp-stdio) that this installer did not write. It was left untouched.`,
    "Tell the user it probably comes from a manual installation. For a JSON file, with their agreement, run the same command with --replace: the old entry is kept and uninstall puts it back. For Codex, ask them to remove that block first.",
    2,
  );
}

const isOurs = (entry: unknown): boolean => JSON.stringify(entry ?? "").includes(JSON.stringify(launcherPath()).slice(1, -1));

type ClientEdit = { text: string; edit: (current: string) => string; foreign: boolean };

/** Throws when this configuration cannot be edited. Setup asks before it changes anything. */
export function planClient(target: ClientTarget, server: ServerCommand, replace: boolean): ClientEdit {
  const text = readIfPresent(target.file)?.toString("utf8") ?? "";
  let edit: (current: string) => string;
  let foreign = false;
  if (target.id === "codex") {
    edit = (current) => addCodexBlock(current, target.file, server);
  } else {
    const servers = parseJsonObject(text, target.file).mcpServers as Record<string, unknown> | undefined;
    const entry = servers?.[SERVER_NAME];
    foreign = entry !== undefined && !isOurs(entry);
    if (foreign && !replace) throw existingEntry(target.file);
    const value = target.id === "claude-code" ? { type: "stdio", ...server } : server;
    edit = (current) =>
      JSON.stringify((parseJsonObject(current, target.file).mcpServers as Record<string, unknown> | undefined)?.[SERVER_NAME]) ===
      JSON.stringify(value)
        ? current
        : setJson(current, target.file, ["mcpServers", SERVER_NAME], value);
  }
  edit(text);
  return { text, edit, foreign };
}

export async function connectClient(
  target: ClientTarget,
  server: ServerCommand,
  records: ClientRecord[],
  replace: boolean,
  report: Reporter,
  save: () => void = () => undefined,
): Promise<void> {
  const { text, edit, foreign } = planClient(target, server, replace);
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
        if (foreign && backup) record.replacedFrom = backup;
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
  const old = record.replacedFrom ? readIfPresent(record.replacedFrom)?.toString("utf8") : undefined;
  const previous = old
    ? (parseJsonObject(old, record.replacedFrom!).mcpServers as Record<string, unknown> | undefined)?.[SERVER_NAME]
    : undefined;
  const { changed } = editFile(record.file, backupsDirectory(), (text) => {
    const servers = parseJsonObject(text, record.file).mcpServers as Record<string, unknown> | undefined;
    // An entry the user has rewritten since is theirs.
    if (!servers || !isOurs(servers[SERVER_NAME])) return text;
    const alone = record.addedSection && previous === undefined && Object.keys(servers).length === 1;
    return setJson(text, record.file, alone ? ["mcpServers"] : ["mcpServers", SERVER_NAME], previous);
  });
  return removeWhenEmpty(changed);
}
