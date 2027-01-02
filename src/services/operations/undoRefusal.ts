import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import type { UndoReasonCode } from "./undoContract.js";

/** What the person or the agent needs to act on a refusal: references, settings and paths, never a text. */
export type UndoFacts = { laterChanges?: string[]; redoRef?: string; setting?: string; statusTool?: string; planRef?: string; changeRef?: string; tool?: string; path?: string; newPath?: string; folder?: string };

const MESSAGES: Partial<Record<UndoReasonCode, string>> = {
  undo_note_changed: "The note changed since, so undoing would lose text. Nothing was written. If laterChanges lists changes, undo those first; otherwise ask the person.",
  undo_path_taken: "Another note now uses the original path. Nothing is overwritten; ask the person.",
  undo_note_missing: "The note is no longer where this change left it. If laterChanges lists changes, undo those first; otherwise ask the person.",
  undo_folder_missing: "The original folder no longer exists. Ask the person to create it again, then preview again.",
  undo_text_expired: "The previous text was erased (retention time or size limit). It is too late to undo this change here.",
  undo_note_too_large: "The note was too large for its text to be kept. Its copy is in the trash chosen in Obsidian.",
  undo_not_recorded: "This change cannot be undone here: its tool is not covered, it was made before this version or with undo switched off, or the file of previous texts was damaged and replaced since.",
  undo_not_applied: "This change was never written. There is nothing to undo.",
  undo_origin_uncertain: "It is not known whether this change was written. Read its state with the status tool of its family first.",
  undo_already_undone: "This change is already undone, wholly or in part. To bring it back, undo redoRef.",
  undo_requires_obsidian: "Obsidian does not answer. Open it with the Local REST API, then try again.",
  undo_bridge_update_required: "Giving a deleted note back needs a newer Atomic Write Bridge. Ask the person to update it in Obsidian.",
  undo_plan_unavailable: "This plan does not exist, has expired, or was in a file that was damaged and replaced. Preview again.",
  undo_key_mismatch: "This idempotencyKey belongs to another request. Use a new one.",
};
const CODES: Partial<Record<UndoReasonCode, BaseErrorCode>> = {
  undo_requires_obsidian: BaseErrorCode.SERVICE_UNAVAILABLE, undo_permission_missing: BaseErrorCode.FORBIDDEN, undo_not_recorded: BaseErrorCode.NOT_FOUND,
  undo_note_missing: BaseErrorCode.NOT_FOUND, undo_plan_unavailable: BaseErrorCode.NOT_FOUND,
};

/** A refusal of undo itself: nothing was written by the refused call. */
export class UndoRefusal extends McpError {
  constructor(readonly reasonCode: UndoReasonCode, readonly facts: UndoFacts = {}, message = MESSAGES[reasonCode] ?? "This change cannot be undone.") {
    super(CODES[reasonCode] ?? BaseErrorCode.CONFLICT, message, { reasonCode, mutationMayHaveApplied: false });
    Object.setPrototypeOf(this, UndoRefusal.prototype);
  }
}
export function refuseUndo(reasonCode: UndoReasonCode, facts?: UndoFacts, message?: string): never { throw new UndoRefusal(reasonCode, facts, message); }
