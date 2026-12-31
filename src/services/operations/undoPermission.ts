import { bridgeSettingHelp } from "../nativeNoteMoveRefusals.js";
import type { Step } from "./undoContract.js";

export type Grant = "edit" | "create" | "move" | "delete";
/** The settings of the Bridge under the names its screen shows, in English and in French. A test compares them with its source. */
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

/** Where the person finds the setting an undo misses. `stopped`: an undo already under way, whose earlier steps may have written. */
export function permissionMessage(setting: string, stopped = false): string {
  const bridge = Object.values(BRIDGE_SETTINGS).find(([english]) => english === setting);
  const [opening, next] = stopped ? ["This step changed nothing.", "call obsidian_undo_apply again with the same arguments"] : ["Nothing was changed.", "plan the undo again"];
  const help = bridge ? bridgeSettingHelp(...bridge)
    : `This needs a setting that only the person can change, in the configuration of this MCP server: ${SERVER_SETTING}, then a restart of the server. Ask them.`;
  return `${opening} ${help} Then ${next}.`;
}

type Capability = { bindingFingerprint?: unknown; enabled?: unknown; supported?: unknown; restore?: unknown } | undefined;
export const capability = (status: unknown, grant: Grant): Capability => {
  const value = status as Record<string, any> | null;
  if (grant === "edit") return value?.backend && { bindingFingerprint: value.backend.bindingFingerprint, enabled: value.backend.writeEnabled, supported: true };
  return value?.[grant === "create" ? "noteCreate" : grant === "move" ? "nativeMove" : "noteDelete"];
};
