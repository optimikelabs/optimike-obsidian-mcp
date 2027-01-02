import { BaseErrorCode, McpError } from "../types-global/errors.js";

/**
 * What the caller tells the person when a write is off: which setting, and where.
 * The only source of these texts, for every family, undo and batches included.
 * The person decides; no text invites the caller to change a setting itself, and
 * none names a tool, since a client may not have it.
 */
type Label = readonly [english: string, french: string];
type Switch = { what: string; plugin: string; settings: readonly (readonly [...Label, use?: string])[] };
const ATOMIC = "Optimike Atomic Write Bridge", BASES = "Bases Bridge (REST)";

/** Under the names the settings screen of each plugin shows. A test compares them with its source. */
export const WRITE_SWITCHES = {
  note_writes_disabled: { what: "Editing notes", plugin: ATOMIC, settings: [["Allow note edits", "Autoriser les écritures atomiques"]] },
  canvas_writes_disabled: { what: "Editing Canvas files", plugin: ATOMIC, settings: [["Allow Canvas edits", "Autoriser les écritures Canvas atomiques"]] },
  base_writes_disabled: { what: "Editing Bases", plugin: BASES, settings: [["Allow Base edits", "Autoriser le CAS atomique des Bases"]] },
  note_create_disabled: { what: "Creating notes", plugin: ATOMIC, settings: [["Allow note creation", "Autoriser la création exclusive de notes"]] },
  file_create_disabled: { what: "Creating this kind of file", plugin: ATOMIC, settings: [
    ["Allow Base creation", "Autoriser la création exclusive de Bases", "for a Base"],
    ["Allow Canvas creation", "Autoriser la création exclusive de Canvas", "for a Canvas"]] },
  move_bridge_grant_disabled: { what: "Moving and renaming notes", plugin: ATOMIC, settings: [["Allow note moves and renames", "Autoriser les déplacements natifs gouvernés"]] },
  delete_bridge_grant_disabled: { what: "Deleting notes", plugin: ATOMIC, settings: [["Allow note deletion", "Autoriser les suppressions gouvernées de notes"]] },
} as const satisfies Record<string, Switch>;

export type WriteSwitchRefusalCode = keyof typeof WRITE_SWITCHES;

export const isWriteSwitchRefusalCode = (value: unknown): value is WriteSwitchRefusalCode =>
  typeof value === "string" && Object.hasOwn(WRITE_SWITCHES, value);

/** `state`: what the refused call left. `why`: what needs the switch, when the request does not show it. `next`: what to do once it is on. */
export type RefusalWording = { state?: string; why?: string; next?: string };
const ASK = "Ask the person whether they want to allow it: only they decide, do not change the setting for them.";

export function writeSwitchMessage(code: WriteSwitchRefusalCode, { state = "Nothing was changed.", why, next = "send the same request again" }: RefusalWording = {}): string {
  const { what, plugin, settings }: Switch = WRITE_SWITCHES[code];
  // The installed server has no tool that deletes a note: it must not ask for that right. Undoing a creation says why it does.
  if (code === "delete_bridge_grant_disabled" && !why && installedBySetup()) {
    return `${what} is turned off in Obsidian, and the setup command that installed this server does not offer it. ${state} The person can delete the note in Obsidian.`;
  }
  const labels = settings.map(([english, french, use]) => `“${english}” (in French: “${french}”)${use ? ` ${use}` : ""}`).join(", or ");
  return `${what} is turned off in Obsidian. This is the default setting. ${state} ${why ? `${why} ` : ""}${ASK} If they do, they open Settings → Community plugins → ${plugin} (in French: Paramètres → Modules complémentaires → ${plugin}) and turn on ${labels}. Then ${next}.`;
}

/** Raised before anything is sent to the vault. */
export const writeSwitchRefusal = (reasonCode: WriteSwitchRefusalCode, hint?: string): McpError =>
  new McpError(BaseErrorCode.FORBIDDEN, writeSwitchMessage(reasonCode), { reasonCode, mutationMayHaveApplied: false, ...(hint ? { hint } : {}) });

/** `setup` starts the server with this file, in its own directory. Read from the environment, never from the disk. */
export const installedBySetup = (): boolean =>
  /[\\/]optimike-obsidian-mcp[\\/]install[\\/]backend\.json$/u.test(process.env.MCP_BACKEND_PID_FILE ?? "");

export function serverWriteModeMessage(reasonCode: "write_mode_readonly" | "write_requires_full_mode", { state = "Nothing was changed.", next }: RefusalWording = {}): string {
  const readonly = reasonCode === "write_mode_readonly";
  return `${readonly ? "This server is read-only: its setting MCP_WRITE_MODE is readonly." : "This operation needs the server setting MCP_WRITE_MODE to be full."} ${state} ${ASK} If they do, they ` + (installedBySetup()
    ? `run this command, then answer the question Obsidian shows${next ? `, and you ${next}` : ""}: npx -y optimike-obsidian-mcp@latest setup --writes on`
    : `set MCP_WRITE_MODE to ${readonly ? "guarded (or to full, which moves and deletions need)" : "full"} in the configuration of this server, then restart it.${next ? ` Then ${next}.` : ""}`);
}
