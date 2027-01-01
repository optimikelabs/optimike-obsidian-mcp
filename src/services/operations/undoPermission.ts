import { config } from "../../config/index.js";
import { serverWriteModeMessage, WRITE_SWITCHES, writeSwitchMessage, type WriteSwitchRefusalCode } from "../writeSwitchRefusals.js";
import type { Step } from "./undoContract.js";

export type Grant = "edit" | "create" | "move" | "delete";
const SWITCHES: Readonly<Record<Grant, WriteSwitchRefusalCode>> = {
  edit: "note_writes_disabled", create: "note_create_disabled", move: "move_bridge_grant_disabled", delete: "delete_bridge_grant_disabled",
};
export const SERVER_SETTING = "MCP_WRITE_MODE=full";
/** Refusals that come from the mode of the server, not from Obsidian. */
export const isServerModeRefusal = (reason: string | undefined) => reason === "write_mode_readonly" || reason === "write_requires_full_mode";

const STEP_GRANTS: Partial<Record<Step["type"], Grant>> = { restore_text: "edit", move: "move", trash: "delete", recreate: "create" };
export const grantOf = (step: Step): Grant | undefined => STEP_GRANTS[step.type];
export const settingName = (grant: Grant | "server"): string => grant === "server" ? SERVER_SETTING : WRITE_SWITCHES[SWITCHES[grant]].settings[0][0];

/** A grant the person may refuse for what else it opens: the request says undo, not deletion. */
const TRASH = "Undoing this creation puts the note in the trash. This setting also allows other deletions of notes, not only this one.";

/** Where the person finds the setting an undo misses. `stopped`: an undo already under way, whose earlier steps may have written. */
export function permissionMessage(setting: string, stopped = false): string {
  const wording = stopped ? { state: "This step changed nothing.", next: "call obsidian_undo_apply again with the same arguments" } : { next: "plan the undo again" };
  const grant = (Object.keys(SWITCHES) as Grant[]).find((name) => settingName(name) === setting);
  return grant ? writeSwitchMessage(SWITCHES[grant], { ...wording, ...(grant === "delete" ? { why: TRASH } : {}) })
    : serverWriteModeMessage(config.mcpWriteMode === "readonly" ? "write_mode_readonly" : "write_requires_full_mode", wording);
}

type Capability = { bindingFingerprint?: unknown; enabled?: unknown; supported?: unknown; restore?: unknown } | undefined;
export const capability = (status: unknown, grant: Grant): Capability => {
  const value = status as Record<string, any> | null;
  if (grant === "edit") return value?.backend && { bindingFingerprint: value.backend.bindingFingerprint, enabled: value.backend.writeEnabled, supported: true };
  return value?.[grant === "create" ? "noteCreate" : grant === "move" ? "nativeMove" : "noteDelete"];
};
