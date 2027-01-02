import { randomUUID } from "node:crypto";
import { BaseErrorCode } from "../types-global/errors.js";
import { NOTE_NAME_MAX_PATH_UNITS } from "./noteNameRules.js";
import { writeSwitchMessage } from "./writeSwitchRefusals.js";

/** Bridge native-move refusals that mean something to the caller: [public code, reasonCode, fixed hint]. */
export const NATIVE_MOVE_REFUSALS = {
  destination_not_free: [BaseErrorCode.CONFLICT, "move_destination_not_free",
    "The destination exists, or a file or folder on its path differs from an existing one only by case or Unicode form. Choose another name. Missing folders are created by the move; if the folder is missing, the Atomic Write Bridge is older than this server and must be updated."],
  note_being_edited: [BaseErrorCode.CONFLICT, "move_note_being_edited",
    "Obsidian has unsaved changes in blockingPath, or that Canvas is on screen in the active Obsidian window. Repairing its links now would lose them, so nothing was moved. Wait a few seconds, or ask the person to leave that tab, then plan again with a new idempotencyKey."],
  citing_file_unsupported: [BaseErrorCode.VALIDATION_ERROR, "move_citing_file_unsupported",
    "A file that cites this note cannot be repaired safely: blockingPath is not a note or a readable Canvas, or is a Canvas of more than 200 cards and links or 5 MB. Without blockingPath, the Atomic Write Bridge is too old to move a note placed in a Canvas: update it. The vault owner can still move the note in Obsidian."],
  move_neighborhood_limit: [BaseErrorCode.VALIDATION_ERROR, "move_neighborhood_limit",
    "More than 200 notes link to the source, or to another note of the same name by a short link that Obsidian would write again (more than 16 when the Atomic Write Bridge is older than this server: update it). Nothing was moved. Inspect them with obsidian_note_links; the vault owner can still move the note in Obsidian."],
  move_reference_limit: [BaseErrorCode.VALIDATION_ERROR, "move_reference_limit",
    "The note to move, or a note that Obsidian would write again with it, has more than 2000 links, unresolved links or backlinks: blockingPath names it. Nothing was moved. Without blockingPath, the Atomic Write Bridge is older than this server and refuses more than 200: update it. The vault owner can still move the note in Obsidian."],
  move_snapshot_byte_limit: [BaseErrorCode.VALIDATION_ERROR, "move_snapshot_byte_limit",
    "The sealed move neighborhood exceeds the plan size limit. The vault owner can still move the note in Obsidian."],
  metadata_snapshot_unavailable: [BaseErrorCode.CONFLICT, "move_metadata_unavailable",
    "Obsidian could not give a stable metadata snapshot of the source or of a note linking to it (note missing, cache not ready or vault changing). Check the source path, wait a moment, then replan."],
  native_moves_disabled: [BaseErrorCode.FORBIDDEN, "move_bridge_grant_disabled",
    writeSwitchMessage("move_bridge_grant_disabled")],
  native_preference_unavailable: [BaseErrorCode.SERVICE_UNAVAILABLE, "move_preference_unavailable",
    "Obsidian's Automatically update internal links preference could not be read, and a move never assumes it. Retry once Obsidian is fully loaded."],
  update_links_disabled_for_linked_note: [BaseErrorCode.FORBIDDEN, "move_update_links_disabled",
    "The note is linked from other notes and Obsidian's Automatically update internal links preference is off, so moving it would break those links. The note was not moved. Ask the person to turn it on in Obsidian: Settings → Files and links → \"Automatically update internal links\" (in French: Paramètres → Fichiers & Liens → \"Toujours mettre à jour les liens internes\"). Then plan the move again."],
  physical_path_unsupported: [BaseErrorCode.VALIDATION_ERROR, "move_physical_path_unsupported",
    "The source or destination crosses a symbolic link, a hard link or a non-regular file; native moves refuse such paths."],
  invalid_note_path: [BaseErrorCode.VALIDATION_ERROR, "move_path_invalid",
    "The source or destination is not an accepted vault Markdown path."],
  same_or_case_only_path: [BaseErrorCode.VALIDATION_ERROR, "move_same_or_case_only_path",
    "Source and destination are the same or differ only by case or Unicode form; that rename is not supported."],
} as const satisfies Record<string, readonly [BaseErrorCode, string, string]>;

type BridgeReason = keyof typeof NATIVE_MOVE_REFUSALS;

/** Bridge reason codes the REST client may keep from a native-move 400 body. */
export const NATIVE_MOVE_BRIDGE_REASONS: readonly string[] = Object.keys(NATIVE_MOVE_REFUSALS);
/** Public reason codes of refused native moves. */
export const NATIVE_MOVE_PUBLIC_REASON_CODES: readonly string[] = Object.values(NATIVE_MOVE_REFUSALS).map(([, code]) => code);
const HINTS = new Set<string>(Object.values(NATIVE_MOVE_REFUSALS).map(([, , hint]) => hint));

/** True only for one of the fixed native-move hints; never a caller-derived string. */
export function isNativeMoveHint(value: unknown): boolean {
  return typeof value === "string" && HINTS.has(value);
}

/** Bridge reasons that name the file in the way. */
export const NATIVE_MOVE_BLOCKING_REASONS: ReadonlySet<string> = new Set(["note_being_edited", "citing_file_unsupported", "move_reference_limit"]);

/** An ordinary vault-relative path: nothing hidden, absolute or outside the vault. */
export function isPlainVaultPath(value: string): boolean {
  return value.length <= 1024 && !/[\\:\u0000-\u001f<>"|?*]/u.test(value) && value.split("/").every((part) => part !== "" && !part.startsWith("."));
}

/**
 * Asks about a destination that another note of the same group still holds. The files Obsidian would touch depend on the
 * name, so it is asked for under a folder that does not exist, in place of the first folders when the path would be too
 * long. A name too long even so, and a Bridge that creates no folder, are asked with a random name.
 */
export async function askForHeldPath<T>(held: boolean, destination: string, ask: (path: string) => Promise<T>): Promise<T> {
  if (!held) return ask(destination);
  const tag = randomUUID().slice(0, 8), parts = destination.split("/"), other = `${parts.slice(0, -1).map((part) => `${part}/`).join("")}${tag}.md`;
  while (parts.length > 1 && parts.join("/").length + tag.length >= NOTE_NAME_MAX_PATH_UNITS) parts.shift();
  const free = [tag, ...parts].join("/");
  if (free.length > NOTE_NAME_MAX_PATH_UNITS) return ask(other);
  try { return await ask(free); }
  catch (error) {
    const reason = (error as { details?: { reasonCode?: unknown } }).details?.reasonCode;
    if (reason !== "destination_not_free" && reason !== "move_destination_not_free") throw error;
    return ask(other);
  }
}

/** Maps a Bridge refusal carried by an error to its public [code, reasonCode, hint], if it is one. */
export function nativeMoveBridgeRefusal(error: unknown): readonly [BaseErrorCode, string, string] | undefined {
  const carrier = error as { details?: { reasonCode?: unknown }; reasonCode?: unknown } | undefined;
  for (const value of [carrier?.details?.reasonCode, carrier?.reasonCode]) {
    if (typeof value === "string" && Object.hasOwn(NATIVE_MOVE_REFUSALS, value)) return NATIVE_MOVE_REFUSALS[value as BridgeReason];
  }
  return undefined;
}
