import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { nativeMovePaths, verifyNativeMovePreflight } from "../nativeNoteMoveContract.js";
import { askForHeldPath, NATIVE_MOVE_REFUSALS, nativeMoveBridgeRefusal } from "../nativeNoteMoveRefusals.js";
import { asNoteNameMcpError } from "../noteNameMcp.js";
import { isPublicReasonCode } from "../../utils/internal/errorHandler.js";
import { noteNameFoldKey } from "../noteNameRules.js";
import { assertWriteAllowed } from "../writePolicy.js";
import { NamesTaken, sameNamePaths } from "./namesTaken.js";
import type { NativeNoteMoveBackend } from "./nativeNoteMoveOperationAdapter.js";
import { MOVE_BATCH_PREFIX, type RunView, type Step } from "./undoContract.js";
import { isUnavailable, reasonOf } from "./undoEngine.js";
import { refuseUndo } from "./undoRefusal.js";
import { writeSwitchMessage } from "../writeSwitchRefusals.js";
import type { UndoRunner } from "./undoRunner.js";
import type { UndoService } from "./undoService.js";

export const MOVE_BATCH_MAX = 25;
/** An apply gives the hand back after this long; the same call resumes. */
const APPLY_BUDGET_MS = 20_000;
const REFERENCE = new RegExp(`^${MOVE_BATCH_PREFIX}([0-9a-f-]{36})$`, "u");

export type NoteMove = { sourcePath: string; destinationPath: string };
export type RefusedMove = { index: number; reasonCode: string; hint?: string; blockingPath?: string; suggestedPath?: string };

/** The whole batch is refused before anything is written; `items` lists every line at fault, not only the first. */
export class MoveBatchRefusal extends McpError {
  constructor(readonly items: RefusedMove[]) {
    super(BaseErrorCode.VALIDATION_ERROR, "Nothing was moved. Correct the lines listed in items, or leave them out, then plan again.",
      { reasonCode: "move_batch_refused", mutationMayHaveApplied: false });
    Object.setPrototypeOf(this, MoveBatchRefusal.prototype);
  }
}
const HINTS = {
  move_batch_duplicate: "Two lines have the same source or the same destination (letter case ignored).",
  move_batch_cycle: "These notes exchange their paths, so none can go first. Move one of them to a free name in a first batch.",
} as const;
/** The runner words its refusals for undo; a batch says the same with the codes of a move. */
const REASONS: Readonly<Record<string, string>> = {
  undo_path_taken: "move_destination_not_free", undo_note_changed: "move_note_changed", undo_note_missing: "move_note_missing",
  undo_permission_missing: "move_bridge_grant_disabled", undo_requires_obsidian: "move_requires_obsidian",
  undo_step_refused: "move_step_refused", undo_step_uncertain: "move_step_uncertain",
};
/** A batch stopped by its switch goes on with the same call; a new plan would refuse the notes already moved. */
const SWITCHED_OFF = writeSwitchMessage("move_bridge_grant_disabled", { state: "This note was not moved.", next: "make the same call again" });
const OUTDATED: ReadonlySet<string> = new Set(["undo_note_changed", "undo_note_missing", "move_unannounced_file"]);
const fold = (path: string) => noteNameFoldKey(path);
const unique = (values: readonly string[]) => [...new Set(values)];
/** `A/B/c.md`: `A`, `A/B`. */
const foldersOf = (path: string) => path.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"));

/**
 * The order asked for, except that a destination held by another note of the batch is freed first.
 * The lines that wait for each other in a circle are returned apart.
 */
export function orderMoves(moves: readonly NoteMove[]): { order: number[]; cycle: number[] } {
  const holder = new Map(moves.map((move, index) => [fold(move.sourcePath), index]));
  const order: number[] = [], state = new Map<number, "open" | "done">(), cycle = new Set<number>();
  for (const start of moves.keys()) {
    const chain: number[] = [];
    for (let at: number | undefined = start; at !== undefined && state.get(at) !== "done"; at = holder.get(fold(moves[at].destinationPath))) {
      if (state.get(at) === "open") { for (const index of chain.slice(chain.indexOf(at))) cycle.add(index); break; }
      state.set(at, "open");
      chain.push(at);
    }
    for (const index of chain.reverse()) { state.set(index, "done"); order.push(index); }
  }
  return { order, cycle: [...cycle].sort((a, b) => a - b) };
}

const UNKNOWN = "This batch does not exist, has expired, or was in a file that was damaged and replaced: some of its notes may have moved. Plan the same moves with a new idempotencyKey: a line refused because its source is missing was probably moved already, so look at its destination and leave it out.";

/** Two to twenty-five moves behind one plan. Not a transaction: note by note, stopping at the first refusal. */
export class NoteMoveBatch {
  constructor(private readonly runner: UndoRunner, private readonly backend: Pick<NativeNoteMoveBackend, "preflight" | "waiting" | "cannotFollow" | "maxNeighbors">,
    private readonly undo: UndoService | undefined,
    private readonly authorize: (phase: "plan" | "apply", sourcePath: string) => void = (phase, sourcePath) =>
      assertWriteAllowed({ operation: phase === "plan" ? "obsidian_note_move_plan" : "obsidian_note_move_apply",
        action: phase, target: sourcePath, targetType: "filePath", destructive: true })) {}

  static owns(planRef: string): boolean { return planRef.startsWith(MOVE_BATCH_PREFIX); }

  async plan(input: readonly NoteMove[], key: string) {
    const refused = new Map<number, RefusedMove>();
    const refuse = (index: number, reasonCode: string, more: Omit<RefusedMove, "index" | "reasonCode"> = {}) => {
      if (!refused.has(index)) refused.set(index, { index, reasonCode, ...more });
    };
    const moves = input.map((move, index): NoteMove => {
      try { return nativeMovePaths(move.sourcePath, move.destinationPath); }
      catch (error) {
        const named = asNoteNameMcpError(error) as { details?: Record<string, unknown> };
        const known = nativeMoveBridgeRefusal({ reasonCode: error instanceof Error ? error.message : undefined }) ?? NATIVE_MOVE_REFUSALS.invalid_note_path;
        const text = (field: string) => typeof named?.details?.[field] === "string" ? named.details[field] as string : undefined;
        refuse(index, text("reasonCode") ?? known[1], { hint: text("hint") ?? known[2], ...(text("suggestedPath") ? { suggestedPath: text("suggestedPath") } : {}) });
        return move;
      }
    });
    for (const side of ["sourcePath", "destinationPath"] as const) {
      const seen = new Map<string, number[]>();
      for (const [index, move] of moves.entries()) seen.set(fold(move[side]), [...seen.get(fold(move[side])) ?? [], index]);
      for (const same of seen.values()) if (same.length > 1) for (const index of same) refuse(index, "move_batch_duplicate", { hint: HINTS.move_batch_duplicate });
    }
    // Two spellings of one new folder: the second would be refused halfway.
    const spelled = new Map<string, string>();
    for (const [index, move] of moves.entries()) if (!refused.has(index)) for (const folder of foldersOf(move.destinationPath)) {
      const first = spelled.get(fold(folder));
      if (first !== undefined && first !== folder) refuse(index, "move_destination_not_free", { hint: NATIVE_MOVE_REFUSALS.destination_not_free[2] });
      else spelled.set(fold(folder), folder);
    }
    const { order, cycle } = orderMoves(moves);
    for (const index of cycle) refuse(index, "move_batch_cycle", { hint: HINTS.move_batch_cycle });

    const known = this.runner.existing("moves", key);
    if (known && known.state !== "planned") {
      // Started already: the vault no longer answers the question this plan asked, its own steps do.
      const view = this.runner.viewOf(known), asked = order.map((index) => moves[index]);
      if (refused.size || view.steps.length !== asked.length || view.steps.some((step, at) => step.path !== asked[at].sourcePath || step.newPath !== asked[at].destinationPath))
        refuseUndo("undo_key_mismatch");
      const sealed = (JSON.parse(known.steps) as { step: Step }[]).map(({ step }) => step);
      return { ...this.worded(view), foldersToCreate: [], affectedPaths: unique(sealed.flatMap((step) => step.type === "move" ? [...step.affects ?? [], step.to] : [])), ...sameNamePaths(sealed) };
    }

    const sources = new Set(moves.map((move) => fold(move.sourcePath)));
    const folders: string[] = [], affected = new Map<number, Awaited<ReturnType<NamesTaken["affectedBy"]>>>(), seals = new Map<number, string>(), names = new NamesTaken();
    for (const index of order) {
      if (refused.has(index)) continue;
      const { sourcePath, destinationPath } = moves[index];
      this.authorize("plan", sourcePath);
      // A destination still held by a note of this batch is free once that note has left: only the source is checked now.
      const held = sources.has(fold(destinationPath));
      try {
        const sealed = verifyNativeMovePreflight(await askForHeldPath(held, destinationPath, (free) => this.backend.preflight(sourcePath, free)));
        const maskedSha256 = await this.runner.sealMove(sourcePath);
        if (maskedSha256 === undefined) { refuse(index, "move_metadata_unavailable", { hint: NATIVE_MOVE_REFUSALS.metadata_snapshot_unavailable[2] }); continue; }
        seals.set(index, maskedSha256);
        if (!held) folders.push(...sealed.createsFolders ?? []);
        affected.set(index, await names.affectedBy(this.backend, sealed, destinationPath));
      } catch (error) {
        const bridge = nativeMoveBridgeRefusal(error);
        // The switch in Obsidian is off: no line is at fault. Said like the refusal of a single move.
        if (bridge === NATIVE_MOVE_REFUSALS.native_moves_disabled) throw new McpError(bridge[0], "Native moves are switched off in the Bridge.", { reasonCode: "move_bridge_grant_disabled", hint: bridge[2] });
        const refusal = bridge === NATIVE_MOVE_REFUSALS.invalid_note_path ? NATIVE_MOVE_REFUSALS.citing_file_unsupported : bridge;
        const reason = refusal?.[1] ?? reasonOf(error);
        // Obsidian closed, an unknown failure: nothing that one line could correct.
        if (!reason || !isPublicReasonCode(reason) || isUnavailable(error)) throw error;
        const details = (error as { details?: { blockingPath?: unknown; hint?: unknown } }).details;
        const hint = refusal?.[2] ?? details?.hint;
        refuse(index, reason, { ...(typeof hint === "string" ? { hint } : {}), ...(typeof details?.blockingPath === "string" ? { blockingPath: details.blockingPath } : {}) });
      }
    }
    if (refused.size) throw new MoveBatchRefusal([...refused.values()].sort((a, b) => a.index - b.index));

    const steps = order.map((index): Step => {
      const { paths, others } = affected.get(index)!;
      return { type: "move", from: moves[index].sourcePath, to: moves[index].destinationPath, maskedSha256: seals.get(index)!, affects: paths, ...(others.length ? { others } : {}) };
    });
    return { ...this.worded(this.runner.seal("moves", key, steps)), foldersToCreate: unique(folders), affectedPaths: unique(order.flatMap((index) => [...affected.get(index)!.paths, moves[index].destinationPath])), ...sameNamePaths(steps),
      ...(this.undo ? names.warnings(true) : {}) };
  }

  async apply(planRef: string, key: string) {
    const runId = this.runId(planRef), known = await this.known(this.runner.view(runId));
    for (const step of known.steps) if (step.state !== "done") this.authorize("apply", step.path);
    // Once taken back, finishing the rest would leave the notes in two places.
    this.undo?.assertNotUndone(planRef);
    this.undo?.assertNotOvertaken(planRef);
    try { return this.worded(await this.known(this.runner.run(runId, key, APPLY_BUDGET_MS))); }
    catch (error) {
      // This call wrote nothing, but an earlier one did: "nothing was written, plan again" would hide the notes already moved.
      const next = known.steps.findIndex((step) => step.state !== "done");
      if (!["disk_full", "disk_full_after_write"].includes(reasonOf(error) ?? "") || known.steps.every((step) => step.state === "pending")) throw error;
      // Every note has moved: only the end of the batch is not recorded yet.
      if (next < 0) return this.worded(known);
      const sent = ["running", "uncertain"].includes(known.steps[next].state);
      return this.worded({ ...known, state: sent ? "uncertain" : "stopped",
        steps: known.steps.map((step, index) => index === next ? { ...step, ...(sent ? { state: "uncertain" as const } : {}), reasonCode: "disk_full" } : step) });
    }
  }

  async status(planRef: string) { return this.worded(await this.known(this.runner.view(this.runId(planRef)))); }

  private async known(view: Promise<RunView>): Promise<RunView> {
    try { return await view; }
    catch (error) { return reasonOf(error) === "undo_plan_unavailable" ? refuseUndo("undo_plan_unavailable", {}, UNKNOWN) : Promise.reject(error); }
  }

  private runId(planRef: string): string { return REFERENCE.exec(planRef)?.[1] ?? refuseUndo("undo_plan_unavailable", {}, UNKNOWN); }

  /** Undo counts texts given back; a batch gives none back. */
  private worded(view: RunView) {
    const { exactNotes: _exact, linksRepairedOnly: _links, ...rest } = view;
    // Refused before any operation: the vault is not the one of the plan, so calling again cannot move this note.
    const outdated = view.steps.some((step) => step.state === "refused" ? !step.planRef && OUTDATED.has(step.reasonCode ?? "") && view.state === "stopped"
      // Sent without a word from Obsidian, and the note is no longer where either answer would leave it: only a new plan reads the vault again.
      : step.state === "uncertain" && step.reasonCode === "undo_note_missing")
      // The record of the batch was lost while it ran.
      || (view.nextAction === "none" && view.state !== "done");
    const undone = this.undo?.isUndone(view.planRef) === true;
    return { ...rest, nextAction: undone ? "none" as const : outdated ? "plan" as const : view.nextAction, steps: view.steps.map((step) => {
      if (step.state === "done" && step.planRef && (undone || this.undo?.isUndone(step.planRef))) return { ...step, reasonCode: "undo_already_undone" };
      if (!step.reasonCode) return step;
      const named = { ...step, reasonCode: REASONS[step.reasonCode] ?? step.reasonCode };
      return step.state === "refused" && named.reasonCode === "move_bridge_grant_disabled" ? { ...named, hint: SWITCHED_OFF } : named;
    }) };
  }
}
