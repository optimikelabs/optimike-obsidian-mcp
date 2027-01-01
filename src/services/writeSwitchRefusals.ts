import { BaseErrorCode, McpError } from "../types-global/errors.js";

/**
 * What the caller tells the person when a write is off: which setting, and where.
 * The person decides; no text invites the caller to change a setting itself, and
 * none names a tool, since a client may not have it.
 */
const plugin = (name: string) => `Settings → Community plugins → ${name}`;
const ATOMIC = plugin("Optimike Atomic Write Bridge");
const label = (english: string, french: string) => `“${english}” (in French: “${french}”)`;
const offInObsidian = (what: string, where: string, setting: string) =>
  `${what} is turned off in Obsidian. This is the default setting. Nothing was changed. Ask the person whether they want to allow it: only they decide, do not change the setting for them. If they do, they open ${where} and turn on ${setting}. Then send the same request again.`;

export const WRITE_SWITCH_MESSAGES = {
  note_writes_disabled: offInObsidian("Editing notes", ATOMIC, label("Allow note edits", "Autoriser les écritures atomiques")),
  canvas_writes_disabled: offInObsidian("Editing Canvas files", ATOMIC, label("Allow Canvas edits", "Autoriser les écritures Canvas atomiques")),
  base_writes_disabled: offInObsidian("Editing Bases", plugin("Bases Bridge (REST)"), label("Allow Base edits", "Autoriser le CAS atomique des Bases")),
  note_create_disabled: offInObsidian("Creating notes", ATOMIC, label("Allow note creation", "Autoriser la création exclusive de notes")),
  file_create_disabled: offInObsidian("Creating this kind of file", ATOMIC,
    `${label("Allow Base creation", "Autoriser la création exclusive de Bases")} for a Base, or ${label("Allow Canvas creation", "Autoriser la création exclusive de Canvas")} for a Canvas`),
  move_bridge_grant_disabled: offInObsidian("Moving and renaming notes", ATOMIC, label("Allow note moves and renames", "Autoriser les déplacements natifs gouvernés")),
  delete_bridge_grant_disabled: offInObsidian("Deleting notes", ATOMIC, label("Allow note deletion", "Autoriser les suppressions gouvernées de notes")),
} as const;

export type WriteSwitchRefusalCode = keyof typeof WRITE_SWITCH_MESSAGES;

export const isWriteSwitchRefusalCode = (value: unknown): value is WriteSwitchRefusalCode =>
  typeof value === "string" && Object.hasOwn(WRITE_SWITCH_MESSAGES, value);

/** Raised before anything is sent to the vault. */
export const writeSwitchRefusal = (reasonCode: WriteSwitchRefusalCode, hint?: string): McpError =>
  new McpError(BaseErrorCode.FORBIDDEN, WRITE_SWITCH_MESSAGES[reasonCode], { reasonCode, mutationMayHaveApplied: false, ...(hint ? { hint } : {}) });

/** `setup` starts the server with this file, in its own directory. Read from the environment, never from the disk. */
const installedBySetup = (): boolean =>
  /[\\/]optimike-obsidian-mcp[\\/]install[\\/]backend\.json$/u.test(process.env.MCP_BACKEND_PID_FILE ?? "");

export function serverWriteModeMessage(reasonCode: "write_mode_readonly" | "write_requires_full_mode"): string {
  const ask = "Nothing was changed. Ask the person whether they want to allow it: only they decide, do not change the setting for them.";
  if (reasonCode === "write_mode_readonly") {
    return `This server is read-only: its setting MCP_WRITE_MODE is readonly. ${ask} ` + (installedBySetup()
      ? "If they do, they run this command, then answer the question Obsidian shows: npx -y optimike-obsidian-mcp@latest setup --writes on"
      : "If they do, they set MCP_WRITE_MODE to guarded (or to full, which moves and deletions need) in the configuration of this server, then restart it.");
  }
  return `This operation needs the server setting MCP_WRITE_MODE to be full, and it is guarded. ` + (installedBySetup()
    ? "Nothing was changed. The setup command that installed this server does not offer this. The person can do it in Obsidian."
    : `${ask} If they do, they set MCP_WRITE_MODE to full in the configuration of this server, then restart it.`);
}
