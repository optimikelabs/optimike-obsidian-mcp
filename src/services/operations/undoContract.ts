/**
 * Contract shared by "undo" and by the batches of note moves.
 *
 * A change is one governed write recorded with the text it replaced. A run is an
 * ordered list of steps (an undo, or a batch of moves), each executed by an
 * existing governed operation. Types, reference prefixes and closed reason codes
 * only: nothing here reads or writes.
 */
export const UNDO_CONTRACT_VERSION = 1 as const;

export const UNDO_PREFIX = "obsidian-undo:v1:";
export const MOVE_BATCH_PREFIX = "obsidian-note-move-batch:v1:";

export type RunKind = "undo" | "moves";
/** `planRef` of a run = prefix of its kind + run id (a UUID). */
export const RUN_PREFIXES: Readonly<Record<RunKind, string>> = { undo: UNDO_PREFIX, moves: MOVE_BATCH_PREFIX };

export type ChangeKind = "edit" | "create" | "move" | "delete" | "other";
export type ChangeOutcome = "prepared" | "committed" | "not_applied" | "uncertain";

export type UndoReasonCode =
  | "undo_note_changed"
  | "undo_path_taken"
  | "undo_note_missing"
  | "undo_folder_missing"
  | "undo_text_expired"
  | "undo_note_too_large"
  | "undo_not_recorded"
  | "undo_not_applied"
  | "undo_origin_uncertain"
  | "undo_already_undone"
  | "undo_permission_missing"
  | "undo_requires_obsidian"
  | "undo_bridge_update_required"
  | "undo_capture_failed"
  | "undo_plan_unavailable"
  | "undo_key_mismatch"
  /** The operation launched by a step refused it; the step carries that operation's `planRef`. */
  | "undo_step_refused"
  /** The effect of a step cannot be established: the run stops and never repeats it. */
  | "undo_step_uncertain";

/** What a write announces just before its effect. */
export type PreparedChange = {
  operationId: string;
  /** Public reference of the operation, its own `planRef`: what `obsidian_undo_plan` receives as `changeRef`. */
  changeRef: string;
  kind: Exclude<ChangeKind, "other">;
  /** Tool family of the write, for example `obsidian_text_patch`. */
  tool: string;
  path: string;
  /** Vault identity sealed by the operation: a change is never undone in another vault. */
  bindingFingerprint: string;
  /** Moves only: the destination. */
  newPath?: string;
  /** Date properties a plugin may rewrite after the write, as configured when it happened. */
  dateKeys: readonly string[];
  /** Text left by the write. Edits and creations; the recorder keeps only its SHA-256 without the date lines. */
  afterText?: string;
  /** The same text once a date plugin has written its whole header again. The note may be in any of these forms. */
  rewrittenTexts?: readonly string[];
  /** Set when the write goes on although it will not be undoable (for example `undo_note_too_large`). */
  unavailableReason?: UndoReasonCode;
};
export type ChangeImage = { path: string; text: string; role: "self" | "neighbour" };

export interface ChangeRecorder {
  /** False when the person switched the kept texts off: callers then skip every extra read. */
  readonly enabled: boolean;
  /** Durable before it returns; throws `undo_capture_failed` before any effect. A second call for the same operation replaces the first. */
  prepare(change: PreparedChange, images: readonly ChangeImage[]): void;
  /** Never throws. */
  settled(operationId: string, outcome: Exclude<ChangeOutcome, "prepared">): void;
  /** A write this contract cannot undo; it still appears in the list. Never throws. */
  other(tool: string, paths: readonly string[], outcome: "committed" | "uncertain"): void;
}

/**
 * One step of a run. `operationId` is always the CHANGE whose kept text or proof the step uses.
 *
 * `restore_text`: gives back the text kept by that change. When the change is an edit, the note must still be what the
 * edit left (date lines apart). When it is a move, only link spellings to the moved notes may differ; otherwise the
 * current text stays, which is not a failure (`linksRepairedOnly`).
 */
export type Step =
  | { type: "restore_text"; path: string; operationId: string }
  /** `maskedSha256`: SHA-256 of the note at planning with its link targets masked (`maskedLinksSha256`). Links rewritten
   * by the earlier steps leave it unchanged, an edit by a person does not. */
  | { type: "move"; from: string; to: string; maskedSha256: string;
      /** Every file this move was announced to touch. The files of all the steps are the only ones a step may rewrite. */
      affects?: string[];
      /** Files written again that do not cite this note, but another one of the name it leaves or takes. The preview names them all. */
      others?: string[] }
  | { type: "trash"; path: string; operationId: string }
  | { type: "recreate"; path: string; operationId: string }
  | { type: "ensure_folder"; path: string };

export type StepState = "pending" | "running" | "done" | "refused" | "uncertain";
export type StepView = {
  index: number;
  action: Step["type"];
  path: string;
  newPath?: string;
  state: StepState;
  /** An `UndoReasonCode`, or the closed reason code of the operation the step launched. */
  reasonCode?: string;
  /** With `undo_permission_missing`: the setting only the person can change. */
  setting?: string;
  /** `planRef` of the operation launched by the step, itself usable as a `changeRef`. */
  planRef?: string;
};

export type RunState = "planned" | "in_progress" | "done" | "stopped" | "uncertain";
export type RunView = {
  contractVersion: typeof UNDO_CONTRACT_VERSION;
  planRef: string;
  state: RunState;
  changeRef?: string;
  steps: StepView[];
  /** Notes given back to the byte (apart from the date lines a plugin owns). */
  exactNotes: number;
  /** Notes someone edited since: their text was kept, only their links were repaired by Obsidian. */
  linksRepairedOnly: string[];
  /** Notes found empty after Obsidian was closed in the middle of a write: their kept text was put back. */
  emptyNotesFilled?: string[];
  /** Notes that are empty now although their earlier text is kept here: a stop or the person emptied them, and nothing was written. */
  notesLeftEmpty?: string[];
  /** Notes with a link that a cut move left behind and that may no longer lead where it did. Nothing was guessed: it stays as it is. */
  linksNotRepaired?: string[];
  /** Notes that someone changed, renamed or deleted after this undo had begun: they are left as they are now. */
  changedSince?: string[];
  /** Notes given back whose header an active date plugin writes again: comments and spelling of the properties go. */
  headersReformatted?: string[];
  /** Where the person finds the setting that stopped this run, or how to go on after a file the preview did not name. */
  guidance?: string;
  /** `plan`: an undo met a file its preview did not name, or a note changed since. Only a new preview can take them in.
   * `ask_person`: the note of a step is not at its path; only the person knows where it went. */
  nextAction: "apply" | "status" | "plan" | "ask_person" | "none";
};

export interface StepRunner {
  /** Durable. Same kind, key and intent: the same run. Same key, other intent: `undo_key_mismatch`. */
  seal(kind: RunKind, key: string, steps: readonly Step[], changeRef?: string): RunView;
  /** Resumes at the first step not done and returns after `budgetMs` at the latest once the current step ends. Finished steps are never repeated. */
  run(runId: string, key: string, budgetMs: number): Promise<RunView>;
  /** Read-only for the vault: reconciles a running step through the status of its operation. */
  view(runId: string): Promise<RunView>;
}
