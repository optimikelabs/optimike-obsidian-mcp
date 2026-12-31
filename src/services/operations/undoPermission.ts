import type { Step } from "./undoContract.js";

export type Grant = "edit" | "create" | "move" | "delete";
/** The Bridge plugin and its settings under the names its screen shows, in English and in French. A test compares them with its source. */
export const BRIDGE_NAME = "Optimike Atomic Write Bridge";
export const BRIDGE_SETTINGS: Readonly<Record<Grant, readonly [string, string]>> = {
  edit: ["Allow note edits", "Autoriser les écritures atomiques"], create: ["Allow note creation", "Autoriser la création exclusive de notes"],
  move: ["Allow note moves and renames", "Autoriser les déplacements natifs gouvernés"], delete: ["Allow note deletion", "Autoriser les suppressions gouvernées de notes"],
};
export const SERVER_SETTING = "MCP_WRITE_MODE=full";
/** Refusals that come from the mode of the server, not from Obsidian. */
export const isServerModeRefusal = (reason: string | undefined) => reason === "write_mode_readonly" || reason === "write_requires_full_mode";

const STEP_GRANTS: Partial<Record<Step["type"], Grant>> = { restore_text: "edit", move: "move", trash: "delete", recreate: "create" };
export const grantOf = (step: Step): Grant | undefined => STEP_GRANTS[step.type];
export const settingName = (grant: Grant | "server"): string => grant === "server" ? SERVER_SETTING : BRIDGE_SETTINGS[grant][0];

/** What was asked, and what to do once the setting is on. `_stopped`: a run already under way, whose earlier steps may have written. */
const ASKED = {
  undo: ["Nothing was changed. Undoing this", "plan the undo again"],
  undo_stopped: ["This step changed nothing. Undoing this", "call obsidian_undo_apply again with the same arguments"],
  moves: ["Nothing was changed. Moving these notes", "plan the moves again"],
  moves_stopped: ["This step changed nothing. Moving these notes", "call obsidian_note_move_apply again with the same arguments"],
} as const;
/** Where the person finds the missing setting. */
export function permissionMessage(setting: string, asked: keyof typeof ASKED): string {
  const bridge = Object.values(BRIDGE_SETTINGS).find(([english]) => english === setting), [opening, next] = ASKED[asked];
  const where = bridge
    ? `that only the person can turn on, in Obsidian: Settings → Community plugins → ${BRIDGE_NAME} → "${bridge[0]}" (in French: Paramètres → Modules complémentaires → ${BRIDGE_NAME} → "${bridge[1]}").`
    : `that only the person can change, in the configuration of this MCP server: ${SERVER_SETTING}, then a restart of the server.`;
  return `${opening} needs a setting ${where} Ask them, then ${next}.`;
}

type Capability = { bindingFingerprint?: unknown; enabled?: unknown; supported?: unknown; restore?: unknown } | undefined;
export const capability = (status: unknown, grant: Grant): Capability => {
  const value = status as Record<string, any> | null;
  if (grant === "edit") return value?.backend && { bindingFingerprint: value.backend.bindingFingerprint, enabled: value.backend.writeEnabled, supported: true };
  return value?.[grant === "create" ? "noteCreate" : grant === "move" ? "nativeMove" : "noteDelete"];
};
