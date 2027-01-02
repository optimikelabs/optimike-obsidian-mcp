import { randomUUID } from "node:crypto";
import path from "node:path/posix";
import { isPublicReasonCode } from "../../utils/internal/errorHandler.js";
import { isCanvasPath, nativeMoveRepairWindowMs } from "../nativeNoteMoveContract.js";
import { runTrace } from "./changeTrace.js";
import { operationDigest } from "./contract.js";
import { assertNoTemplateCodeCopied } from "../deniedFolders.js";
import { diskFullRefusal } from "./diskFull.js";
import { asksFor, endsLike, headerLinks, lineLinkPairs, linkPath, linkSpellingPairs, linkTargets, maskedLinksSha256, respellLinks, spellsPath, stillSays, withLinks } from "./linkForms.js";
import {
  RUN_PREFIXES, UNDO_CONTRACT_VERSION, type RunKind, type RunState, type RunView, type Step, type StepRunner, type StepState,
} from "./undoContract.js";
import { isUnavailable, reasonOf, type UndoEngine, type UndoOperation, type UndoReceipt } from "./undoEngine.js";
import { capability, grantOf, isServerModeRefusal, permissionMessage, SERVER_SETTING, settingName } from "./undoPermission.js";
import { refuseUndo as refuse } from "./undoRefusal.js";
import { CONTENT_CHANGED } from "./undoRecorder.js";
import { textSha256, type StoredChange, type StoredRun, type UndoStore } from "./undoStore.js";
import { withCurrentDates, withoutDates } from "./undoText.js";

/** How long a run stays with a server that died while executing it. */
const LEASE_MS = 30_000;
/** A preview older than this describes a vault that has moved on. */
export const RUN_PLAN_LIFETIME_MS = 24 * 60 * 60 * 1000;
const CONFLICT_RETRIES = 3;
/** Obsidian saves what is typed after two seconds at most. */
const EDITOR_SAVE_WAIT_MS = 1_000;
/** Refusals of a move that end by themselves: a date plugin wrote a citing note, or someone has just typed in it. */
const PASSING_MOVE_REFUSALS = new Set(["undo_note_changed", "move_metadata_unavailable", "move_note_being_edited"]);

type StepRecord = {
  step: Step;
  state: StepState;
  /** Part of the key of the launched operation: raised only once the previous attempt is proven without effect. */
  attempt: number;
  planRef?: string;
  reasonCode?: string;
  /** The setting only the person can change, when that is what stopped the step. */
  setting?: string;
  /** The file that prevented the step, when its refusal named one. */
  blockingPath?: string;
  /** Texts only: the note is what was kept (true), or only its links were repaired (false). */
  exact?: boolean;
  /** Texts only: an active date plugin writes the header of this text again after it. */
  reformatted?: boolean;
  /** Obsidian was closed during an earlier attempt of this step: it may have left the note empty. */
  interrupted?: boolean;
  /** An earlier attempt of this step may have given the text back before its answer was lost: what the note says now may come after it. */
  landed?: boolean;
  /** An earlier call ended without knowing what this step did: its own account of it is not trusted. */
  stopped?: boolean;
  /** Moves only: earlier attempts that may have begun to repair links before the note was found at its old path again. */
  earlier?: string[];
  /** Texts only: someone changed, renamed or deleted the note meanwhile. It is left as it is. */
  changed?: boolean;
  /** Moves only: no receipt says that Obsidian finished it, it may have been closed while it repaired the links. */
  cut?: boolean;
  /** Notes found empty whose kept text was put back, by this step. */
  filled?: string[];
  /** Notes that stay empty although a text of theirs is kept here, and no AI emptied them. */
  empty?: string[];
  /** Cut moves only: notes with a link that could not be made to follow. */
  unrepaired?: string[];
};
/** `cut`: no receipt says that this move was finished, the note was only found at its new path. `over`: see `reconcile`. */
type StepEnd = Pick<StepRecord, "state" | "reasonCode" | "setting" | "blockingPath" | "exact" | "reformatted" | "planRef" | "unrepaired" | "changed" | "empty"> & { cut?: boolean; over?: boolean };
type Prepared = { operation: UndoOperation; exact?: boolean; reformatted?: boolean; fills?: boolean; unrepaired?: string[]; changed?: boolean };
type MoveStep = Extract<Step, { type: "move" }>;
class TakenOver extends Error {}
/** One call of `run`: how it records its steps, and the last one it sent to the vault. */
type Execution = { save(): void; sent?: number };

/** Reason codes of the launched operations that have an undo wording. */
const REASONS: Readonly<Record<string, string>> = {
  [CONTENT_CHANGED]: "undo_note_changed",
  move_destination_not_free: "undo_path_taken", note_create_target_exists: "undo_path_taken", create_target_exists: "undo_path_taken",
  note_name_case_collision: "undo_path_taken", note_not_found: "undo_note_missing", delete_note_not_found: "undo_note_missing",
  move_bridge_grant_disabled: "undo_permission_missing", note_delete_disabled: "undo_permission_missing", delete_bridge_grant_disabled: "undo_permission_missing",
  note_writes_disabled: "undo_permission_missing", note_create_disabled: "undo_permission_missing", write_mode_readonly: "undo_permission_missing", write_requires_full_mode: "undo_permission_missing",
};
/** A reason that is not in the public catalogue is not told, as in any other answer. */
function publicReason(reason: string | undefined): string {
  const known = reason === undefined ? undefined : REASONS[reason] ?? reason;
  return known !== undefined && isPublicReasonCode(known) ? known : "undo_step_refused";
}
const refusedFor = (reason: string | undefined, planRef: string | undefined): StepEnd =>
  ({ state: "refused", reasonCode: publicReason(reason), planRef, ...(isServerModeRefusal(reason) ? { setting: SERVER_SETTING } : {}) });
const UNANNOUNCED = "A file that the preview did not list now has a link to the note of the refused step, and Obsidian would rewrite it.";
/** An undo that met a file its preview did not name. The change it takes back counts as undone as soon as one step is done. */
const unannouncedGuidance = (begun: boolean) => begun
  ? `${UNANNOUNCED} This step changed nothing; the steps marked done stay done. To go on, undo this undo first (obsidian_undo_plan with this planRef as changeRef), then preview the undo of the original change again. Or, if the person removes that link, call obsidian_undo_apply again with the same arguments.`
  : `${UNANNOUNCED} Nothing was changed. Call obsidian_undo_plan again with the same changeRef and a new idempotencyKey: the new preview lists that file.`;
const NOT_REVIEWED = "Every step is done, but Obsidian or the server stopped meanwhile and the notes were not read again yet: this undo is not finished, and its lists are not checked. Call obsidian_undo_apply again with the same arguments.";
const CHANGED = "The notes in changedSince were changed, renamed or deleted by someone meanwhile. They are left as they are now, and may not have their earlier text. Tell the person.";
const noteChangedGuidance = (begun: boolean) => begun
  ? "The note of the refused step was changed since the preview, and is left as it is. The steps marked done stay done. To go on, undo this undo first (obsidian_undo_plan with this planRef as changeRef), then preview the undo of the original change again."
  : "The note of the refused step was changed since the preview. Nothing was changed. Call obsidian_undo_plan again with the same changeRef and a new idempotencyKey.";
const MOVED_AWAY = "The note of the step marked undo_note_missing is not where this undo expects it: someone renamed, moved or deleted it, or it is already back, or the note at its new path says something else and may be another one. Nothing more was written. Look where it is and ask the person. Once it is at the path of that step again, call obsidian_undo_apply again with the same arguments. If the person says that the note at newPath is that one, rewritten, move it back to that path first (obsidian_note_move_plan): its new text stays.";
const GONE = "The note to put in the trash is no longer at its path: it went to the trash, or someone renamed or deleted it. This cannot be told apart, so the step is not marked done. Nothing more can be done here: look in the trash and ask the person.";
const GIVEN_THEN_GONE = "Obsidian was asked to give this note back, and it is not at its path: someone may have renamed it since. Ask the person. Calling obsidian_undo_apply again with the same arguments creates it once more.";
const FILLED = "The notes in emptyNotesFilled were empty, and their text was put back: Obsidian can leave a note empty when it is closed while it writes. Tell the person, who may have emptied one on purpose.";
const LEFT_EMPTY = "The notes in notesLeftEmpty are empty now: Obsidian was closed while it wrote them, or the person emptied them. Nothing tells which, so they are left empty. Tell the person. This server still keeps their earlier text: preview the undo of that move again (obsidian_undo_plan, new idempotencyKey). If its warning empty_notes_get_text_back names them, applying it puts the text back, and takes the move back too. If not, the person can look in File recovery in Obsidian.";
const LEFT_BEHIND = "The notes in linksNotRepaired may have a link that no longer leads where it did: Obsidian was closed while it repaired them, and nothing says for certain which note the link meant, or someone renamed or deleted the note meanwhile. They are left as they are. Tell the person, who can check these links.";
const UNDO_GIVES_BACK = "Undoing these moves (obsidian_undo_plan with this planRef as changeRef) gives every note its exact text back.";
/** An earlier call of this run may have written. */
const wroteBefore = (steps: readonly StepRecord[]) => steps.some(({ state, planRef }) => state === "done" || (planRef !== undefined && ["running", "uncertain"].includes(state)));
const settledWithoutEffect = (outcome: string | null) => ["rejected", "conflict", "failed", "expired"].includes(outcome ?? "");

/**
 * Executes a run step by step through the governed operations. The attempt is stored before its operation is launched
 * and gives it its idempotency key, so a restarted server finds the same operation again instead of launching another.
 */
export class UndoRunner implements StepRunner {
  private readonly owner = randomUUID();
  private readonly active = new Set<string>();

  constructor(private readonly store: () => UndoStore, private readonly engine: UndoEngine,
    private readonly denied: (path: string) => boolean = () => false, private readonly now: () => number = Date.now,
    private readonly sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))) {}

  static keyDigest(kind: RunKind, key: string): string { return operationDigest({ kind, key }); }

  /** The run of this key, checked against the change it is about. */
  existing(kind: RunKind, key: string, changeRef?: string): StoredRun | undefined {
    const run = this.store().runByKey(UndoRunner.keyDigest(kind, key));
    if (run && this.pathsOf(run).some(this.denied)) return refuse("undo_plan_unavailable");
    if (run && changeRef !== undefined && run.changeRef !== changeRef) this.keyMismatch();
    return run;
  }
  private keyMismatch(): never { return refuse("undo_key_mismatch"); }

  seal(kind: RunKind, key: string, steps: readonly Step[], changeRef?: string): RunView {
    const intentDigest = operationDigest({ kind, steps, changeRef: changeRef ?? null });
    const run = this.store().putRun({ runId: randomUUID(), kind, keyDigest: UndoRunner.keyDigest(kind, key), intentDigest, changeRef: changeRef ?? null,
      steps: JSON.stringify(steps.map((step): StepRecord => ({ step, state: "pending", attempt: 1 }))), state: "planned" });
    // An undo is identified by its change: two servers previewing at once may read slightly different notes.
    if (kind === "undo" ? run.changeRef !== (changeRef ?? null) : run.intentDigest !== intentDigest) this.keyMismatch();
    return this.viewOf(run);
  }

  viewOf(run: StoredRun): RunView {
    const steps = JSON.parse(run.steps) as StepRecord[], state = run.state as RunState;
    // A batch of moves says it in the hint of the step (noteMoveBatch.ts).
    const missing = run.kind === "undo" ? steps.find((record) => record.setting)?.setting : undefined;
    const unannounced = run.kind === "undo" && steps.some((record) => record.state === "refused" && record.reasonCode === "move_unannounced_file");
    const texts = new Map<string, boolean>(), reformatted = steps.filter((record) => record.state === "done" && record.reformatted).map(({ step }) => (step as { path: string }).path);
    for (const { step, state: done, exact } of steps) if (done === "done" && "operationId" in step && step.type !== "trash") texts.set(step.path, exact !== false);
    const stopped = run.kind === "undo" && state !== "done" ? steps.find((record) => ["refused", "uncertain"].includes(record.state)) : undefined;
    const away = stopped?.reasonCode === "undo_note_missing" && ["move", "trash", "recreate"].includes(stopped.step.type), changedNote = stopped?.state === "refused" && stopped.reasonCode === "undo_note_changed";
    const changed = steps.filter((record) => record.state === "done" && record.changed && !record.empty).map(({ step }) => (step as { path: string }).path);
    // Under the name the note has once the moves that followed are made.
    const nowAt = (path: string, index: number) => steps.slice(index + 1).reduce((at, { step, state: done }) => step.type === "move" && done === "done" && step.from === at ? step.to : at, path);
    const filled = [...new Set(steps.flatMap((record) => record.step.type === "move" || record.state === "done" ? record.filled ?? [] : []))], unrepaired = [...new Set(steps.flatMap((record, index) => (record.step.type === "move" || record.state === "done" ? record.unrepaired ?? [] : []).map((path) => nowAt(path, index))))].filter((path) => texts.get(path) !== true);
    const empty = [...new Set(steps.flatMap((record, index) => (record.empty ?? []).map((path) => nowAt(path, index))))].filter((path) => texts.get(path) !== true);
    const guidance = [...(missing ? [permissionMessage(missing, true)] : unannounced ? [unannouncedGuidance(steps.some((record) => record.state === "done"))]
      : changedNote ? [noteChangedGuidance(steps.some((record) => record.state === "done"))] : away ? [stopped.step.type === "move" ? MOVED_AWAY : stopped.step.type === "trash" ? GONE : GIVEN_THEN_GONE] : []), ...(run.kind === "undo" && state === "in_progress" && steps.every((record) => record.state === "done") ? [NOT_REVIEWED] : []), ...(changed.length ? [CHANGED] : []), ...(filled.length ? [FILLED] : []), ...(empty.length ? [LEFT_EMPTY] : []), ...(unrepaired.length ? [LEFT_BEHIND] : []), ...(run.kind === "moves" && (unrepaired.length || empty.length) ? [UNDO_GIVES_BACK] : [])];
    return {
      contractVersion: UNDO_CONTRACT_VERSION, planRef: RUN_PREFIXES[run.kind] + run.runId, state, ...(run.changeRef ? { changeRef: run.changeRef } : {}),
      steps: steps.map(({ step, state: stepState, reasonCode, setting, blockingPath, planRef }, index) => ({ index, action: step.type,
        path: step.type === "move" ? step.from : step.path, ...(step.type === "move" ? { newPath: step.to } : {}), state: stepState,
        ...(reasonCode ? { reasonCode } : {}), ...(missing && setting ? { setting } : {}), ...(blockingPath && !this.denied(blockingPath) ? { blockingPath } : {}), ...(planRef ? { planRef } : {}) })),
      exactNotes: [...texts].filter(([path, exact]) => exact && !reformatted.includes(path)).length,
      linksRepairedOnly: [...texts].filter(([path, exact]) => !exact && !unrepaired.includes(path) && !changed.includes(path) && !empty.includes(path) && !filled.includes(path)).map(([path]) => path),
      ...(filled.length ? { emptyNotesFilled: filled } : {}), ...(empty.length ? { notesLeftEmpty: empty } : {}), ...(unrepaired.length ? { linksNotRepaired: unrepaired } : {}),
      ...(changed.length ? { changedSince: changed } : {}),
      ...(reformatted.length ? { headersReformatted: reformatted } : {}),
      ...(guidance.length ? { guidance: guidance.join(" ") } : {}),
      // Calling again is always safe: a step is launched again only once its earlier attempt is proven without effect.
      nextAction: state === "done" ? "none" : unannounced || changedNote ? "plan" : away ? "ask_person" : "apply",
    };
  }

  private require(runId: string): StoredRun {
    const run = this.store().getRun(runId);
    if (!run || this.pathsOf(run).some(this.denied)) return refuse("undo_plan_unavailable");
    return run;
  }
  /** Every path the run names, and every file its moves were announced to rewrite. */
  pathsOf(run: StoredRun): string[] {
    return (JSON.parse(run.steps) as StepRecord[]).flatMap(({ step }) => step.type === "move" ? [step.from, step.to, ...step.affects ?? []] : [step.path]);
  }

  async view(runId: string): Promise<RunView> {
    const run = this.require(runId);
    const steps = JSON.parse(run.steps) as StepRecord[];
    // A lease this server could not give back (a full disk) does not mean that it still works.
    const executing = run.leaseUntil > this.now() && (run.owner !== this.owner || this.active.has(runId));
    // Read-only: only says what is known now, the next apply records it.
    for (const record of steps) {
      if (!record.planRef || !["running", "uncertain"].includes(record.state) || executing) continue;
      try {
        const receipt = await this.engine.operationStatus(record.planRef);
        if (receipt.outcome === "committed") Object.assign(record, { state: "done", stopped: true });
      } catch { /* Obsidian is closed: the stored state stands. */ }
    }
    const made = run.state !== "done" && steps.every((record) => record.state === "done");
    return this.viewOf({ ...run, steps: JSON.stringify(steps), state: !made ? run.state : this.owesReview(run, steps) ? "in_progress" : "done" });
  }

  async run(runId: string, key: string, budgetMs: number): Promise<RunView> {
    let run = this.require(runId);
    // An undo that has begun may be finished by another conversation, which was given its reference and not its key.
    const begun = run.kind === "undo" && wroteBefore(JSON.parse(run.steps) as StepRecord[]);
    if (!begun && run.keyDigest !== UndoRunner.keyDigest(run.kind, key)) this.keyMismatch();
    if (run.state === "done") return this.viewOf(run);
    if (run.state === "planned" && this.now() - run.createdAt > RUN_PLAN_LIFETIME_MS) return refuse("undo_plan_unavailable");
    // One executor: across processes by the lease, inside this process by the set.
    const earlier = wroteBefore(JSON.parse(run.steps) as StepRecord[]);
    // A full disk is told as such; "nothing was written" would be false once an earlier call wrote.
    const told = (error: unknown) => earlier && reasonOf(error) === "disk_full" ? diskFullRefusal(true) : error;
    let claimed: boolean;
    try { claimed = !this.active.has(runId) && this.store().claimRun(runId, this.owner, LEASE_MS); } catch (error) { throw told(error); }
    if (!claimed) return { ...this.viewOf(run), state: "in_progress", nextAction: "status" };
    this.active.add(runId);
    const started = this.now();
    let renewal: NodeJS.Timeout;
    const renewLater = (delay: number) => {
      renewal = setTimeout(() => {
        let done = false;
        try { done = this.store().withoutWaiting(() => { this.store().claimRun(runId, this.owner, LEASE_MS); }); } catch { /* Tried again. */ }
        renewLater(done ? LEASE_MS / 4 : 100);
      }, delay).unref();
    };
    renewLater(LEASE_MS / 4);
    let steps: StepRecord[] = [], reviewed = false;
    const execution: Execution = { save: () => save("in_progress") };
    const save = (state: RunState) => {
      if (!this.store().saveRun(runId, this.owner, JSON.stringify(steps), state, LEASE_MS)) throw new TakenOver();
    };
    try {
      run = this.require(runId);
      steps = JSON.parse(run.steps) as StepRecord[];
      let state: RunState = "in_progress";
      for (const [index, record] of steps.entries()) {
        if (record.state === "done") continue;
        if (this.now() - started > budgetMs) return this.viewOf({ ...run, steps: JSON.stringify(steps), state: "in_progress" });
        const { cut, over: _over, ...end } = await this.withSetting(record.step, await runTrace.run({ runId, index }, () => this.execute(runId, index, steps, execution)));
        const unfinished = end.state === "done" && record.step.type === "move" ? [...(record.earlier ?? []), ...(cut ? [end.planRef!] : [])] : [];
        if (unfinished.length) {
          // Obsidian was closed during this move and will not go on by itself. Until its links follow, the step is not done.
          Object.assign(record, { unrepaired: undefined, empty: undefined, cut: true });
          let mended: "done" | "later" | StepEnd = "done";
          for (const planRef of unfinished) if (mended === "done")
            mended = await runTrace.run({ runId, index }, () => this.finishCutMove(runId, index, steps, record, record.step as MoveStep, planRef, started + budgetMs, execution));
          if (mended === "later") return this.viewOf({ ...run, steps: JSON.stringify(steps), state: "in_progress" });
          if (mended !== "done") Object.assign(end, mended);
          else if (record.unrepaired?.length) end.reasonCode = "move_links_unverified";
        // Also when the answer of the move was lost: only links seen repaired are announced without a word.
        } else if (end.state === "done" && record.step.type === "move" && await this.awaitLinkRepair(end.planRef!, record.step.affects?.length) !== "verified") end.reasonCode = "move_links_unverified";
        Object.assign(record, { reasonCode: undefined, setting: undefined, blockingPath: undefined }, end);
        if (end.state === "done") { save("in_progress"); continue; }
        state = end.state === "uncertain" ? "uncertain" : "stopped";
        save(state);
        return this.viewOf(this.require(runId));
      }
      if (this.owesReview(run, steps)) try { await this.review(steps); } catch (error) {
        if (!isUnavailable(error)) throw error;
        return this.viewOf({ ...run, steps: JSON.stringify(steps), state: "in_progress" });
      }
      reviewed = true;
      state = "done";
      save(state);
      // Nothing is left of a cut: a note found empty later was emptied by someone.
      if (!steps.some((record) => record.unrepaired?.length || record.empty?.length)) for (const record of steps) if (record.cut) try { this.store().setOutcome(operationOf(record.planRef!), "committed"); } catch { /* A full disk: the run is done all the same. */ }
      return this.viewOf(this.require(runId));
    } catch (error) {
      let stored: StoredRun | undefined;
      try { stored = this.store().getRun(runId); } catch { /* A full disk, or a file held by another program. */ }
      // Another server continues this undo, and this one may already have written: say what is recorded, not "nothing".
      if (error instanceof TakenOver && stored) {
        const view = this.viewOf(stored);
        return view.state === "done" ? view : { ...view, state: "in_progress", nextAction: "status" };
      }
      if (execution.sent === undefined) return error instanceof TakenOver ? refuse("undo_plan_unavailable") : Promise.reject(told(error));
      // This call wrote, and can no longer record it: only its own memory says how far it went.
      for (const [index, record] of steps.entries()) if (record.state === "running")
        Object.assign(record, index === execution.sent ? { state: "uncertain", reasonCode: "undo_step_uncertain" } : { state: "pending" });
      const next = steps.find((record) => record.state === "pending"), reason = reasonOf(error);
      if (next && reason && isPublicReasonCode(reason)) next.reasonCode = reason;
      const state = steps.every((record) => record.state === "done") ? reviewed || !this.owesReview(run, steps) ? "done" : "in_progress"
        : stored && !steps.some((record) => record.state === "uncertain") ? "stopped" : "uncertain";
      const view = this.viewOf({ ...run, steps: JSON.stringify(steps), state });
      return stored || state === "done" ? view : { ...view, nextAction: "none" };
    } finally {
      clearTimeout(renewal!);
      this.active.delete(runId);
      this.store().releaseRun(runId, this.owner);
    }
  }

  private async execute(runId: string, index: number, steps: StepRecord[], execution: Execution): Promise<StepEnd> {
    const record = steps[index];
    if (record.planRef && ["running", "uncertain"].includes(record.state)) {
      record.stopped = true;
      const known = await this.reconcile(record);
      if (typeof known === "object") return known;
      if (known === "over") this.mayHaveLanded(record);
      record.attempt += 1;
      record.interrupted = true;
      delete record.planRef;
    } else if (record.state === "refused") {
      record.attempt += 1;
      delete record.planRef;
    }
    for (let retry = 0; ; retry++) {
      let prepared: Prepared | StepEnd;
      try { prepared = await this.prepare(record, steps); }
      catch (error) { return this.refused(error, record); }
      if (!("operation" in prepared)) return prepared;
      record.reformatted = prepared.reformatted;
      // Stored with the attempt: said even if its answer is lost.
      if (record.step.type !== "move") Object.assign(record, { filled: prepared.fills ? [(record.step as { path: string }).path] : undefined, exact: prepared.exact, changed: prepared.changed, unrepaired: prepared.unrepaired });
      const end = await this.launch(runId, index, steps, prepared.operation, execution);
      if (end.state === "done" && prepared.exact !== undefined) end.exact = prepared.exact;
      if (end.state === "done") Object.assign(end, prepared.unrepaired ? { unrepaired: prepared.unrepaired } : {}, prepared.changed ? { changed: true } : {});
      // With a date plugin, a note whose header cannot be read is not written. Obsidian already repaired its links: this never stops the undo halfway.
      if (end.state === "refused" && UNREADABLE_HEADER.has(end.reasonCode ?? "") && record.step.type === "restore_text" && this.store().getChange(record.step.operationId)?.kind === "move") {
        // After a stop, nothing says that it did: the note is named as one to check, or as one left empty.
        record.filled = undefined;
        return { state: "done", exact: false, ...(prepared.fills ? { empty: [record.step.path] } : steps.some((other) => other.cut) ? { unrepaired: [record.step.path] } : {}) };
      }
      if (end.over && retry < CONFLICT_RETRIES) {
        record.attempt += 1;
        record.interrupted = true;
        delete record.planRef;
        continue;
      }
      // The note moved between the reading and the write (a date plugin, an editor): judge the new text again.
      const passing = ["restore_text", "trash"].includes(record.step.type) ? end.reasonCode === "undo_note_changed"
        : record.step.type === "move" && PASSING_MOVE_REFUSALS.has(end.reasonCode ?? "");
      if (end.state !== "refused" || !passing || retry >= CONFLICT_RETRIES) return end;
      record.attempt += 1;
      delete record.planRef;
      await this.sleep(end.reasonCode === "move_note_being_edited" ? EDITOR_SAVE_WAIT_MS : 150 * (retry + 1));
    }
  }

  /** This attempt is over, and nobody knows what it did: the next one judges the note as it is. */
  private mayHaveLanded(record: StepRecord): void {
    record.landed = true;
    if (record.step.type !== "move") return;
    (record.earlier ??= []).push(record.planRef!);
    this.store().setOutcome(operationOf(record.planRef!), "not_applied"); // The note is where it was: this attempt is not one more move to undo.
  }
  /** Names the setting of the Bridge that stopped this step: some operations refuse without saying which one is off. */
  private async withSetting(step: Step, end: StepEnd): Promise<StepEnd> {
    const grant = grantOf(step);
    if (end.state !== "refused" || end.setting || !grant || !["undo_step_refused", "undo_permission_missing"].includes(end.reasonCode ?? "")) return end;
    let off = end.reasonCode === "undo_permission_missing";
    if (!off) try { off = capability(await this.engine.status(), grant)?.enabled === false; } catch { /* Obsidian no longer answers: the refusal stays as it is. */ }
    return off ? { ...end, reasonCode: "undo_permission_missing", setting: settingName(grant) } : end;
  }

  private refused(error: unknown, record: StepRecord): StepEnd {
    if (isUnavailable(error)) return { state: "pending", reasonCode: "undo_requires_obsidian", planRef: record.planRef };
    const blockingPath = (error as { details?: { blockingPath?: unknown } }).details?.blockingPath;
    return { ...refusedFor(reasonOf(error), record.planRef), ...(typeof blockingPath === "string" ? { blockingPath } : {}) };
  }

  private async launch(runId: string, index: number, steps: readonly StepRecord[], operation: UndoOperation, execution: Execution): Promise<StepEnd> {
    const record = steps[index], key = `undo:${runId}:${index}:${record.attempt}`;
    record.state = "running";
    execution.save();
    let receipt: UndoReceipt, added: string | undefined;
    try {
      receipt = await operation.plan(key);
      added = await this.unannounced(record.step, receipt.affectedPaths ?? [], steps);
    } catch (error) { return this.refused(error, record); } // Nothing is written yet, and an earlier plan of this key would have answered.
    if (added !== undefined) return { state: "refused", reasonCode: "move_unannounced_file", blockingPath: added, planRef: undefined };
    record.planRef = receipt.planRef;
    execution.save();
    execution.sent = index;
    try { receipt = await operation.apply(receipt.planRef, key); }
    catch (error) {
      try { receipt = await this.engine.operationStatus(receipt.planRef); }
      catch { return { state: "uncertain", reasonCode: "undo_step_uncertain", planRef: record.planRef }; }
      if (receipt.phase === "planned") return this.refused(error, record);
    }
    const ended = this.endOf(receipt, record);
    if (ended) return ended;
    const known = await this.reconcile(record);
    if (known === "over") this.mayHaveLanded(record);
    return typeof known === "string" ? { state: "refused", reasonCode: "undo_step_refused", planRef: record.planRef, over: known === "over" } : known;
  }

  /** A file this move would rewrite although the plan of the run named it nowhere. Notes the run already moved go by their new path. */
  private async unannounced(step: Step, affected: readonly string[], steps: readonly StepRecord[]): Promise<string | undefined> {
    if (step.type !== "move" || !step.affects) return undefined;
    const moves = steps.flatMap(({ step: other, state }) => other.type === "move" ? [{ ...other, done: state === "done" }] : []);
    const announced = new Set(moves.flatMap((move) => move.affects ?? []).map((path) => moves.find((move) => move.done && move.from === path)?.to ?? path));
    for (const path of affected) {
      if (path === step.from || announced.has(path)) continue;
      // A step taken back on its own put its note there again; any other note at this path is a newcomer.
      const back = moves.find((move) => move.done && move.from === path);
      if (!back || !sameSeal(await this.sealMove(path), back.maskedSha256)) return path;
    }
    return undefined;
  }

  /** `undefined`: the receipt does not settle the step. A write still watched for a date plugin says nothing either: a
   * server that died before its request leaves the same receipt, so the note itself is read. */
  private endOf(receipt: UndoReceipt, record: StepRecord): StepEnd | undefined {
    const planRef = record.planRef ?? receipt.planRef;
    if (receipt.outcome === "committed") return { state: "done", planRef };
    if (!settledWithoutEffect(receipt.outcome)) return undefined;
    return refusedFor(receipt.refusal?.reasonCode ?? (receipt.outcome === "conflict" ? "undo_note_changed" : undefined), planRef);
  }

  /**
   * What became of an operation whose answer was lost. `absent`: it had no effect and never will. `over`: the vault does not
   * show its effect, it may have had one, and nothing of it can still arrive. The note as it is now decides then.
   */
  private async reconcile(record: StepRecord): Promise<StepEnd | "absent" | "over"> {
    const planRef = record.planRef!;
    const uncertain: StepEnd = { state: "uncertain", reasonCode: "undo_step_uncertain", planRef };
    let receipt: UndoReceipt;
    try { receipt = await this.engine.operationStatus(planRef); }
    catch (error) {
      if (isUnavailable(error) || !["note_not_found", "resource_not_found"].includes(reasonOf(error) ?? "")) return uncertain;
      // The status reads the note, which is not there any more. What the Bridge knows of the request still counts.
      receipt = { planRef, phase: "terminal", outcome: "outcome_unknown" };
    }
    if (receipt.phase === "planned") return "absent";
    const ended = this.endOf(receipt, record);
    if (ended) return ended.state === "refused" ? "absent" : ended;
    if (receipt.running) return uncertain;
    try {
      const reached = await this.reached(record.step, planRef);
      if (reached === "elsewhere") return { ...uncertain, reasonCode: "undo_note_missing" };
      if (reached) return { state: "done", planRef, cut: true };
      const ended = receipt.outcome === null ? undefined : await this.engine.effectOver(planRef);
      if (ended === undefined) return uncertain;
      // Nobody can tell a note that went to the trash from a note that someone renamed.
      if (record.step.type === "trash" && (await this.engine.read(record.step.path)) === undefined) return { state: "refused", reasonCode: "undo_note_missing", planRef };
      // Given back and then changed, or renamed: launched again by itself, this step would undo what the person did.
      if (["trash", "recreate"].includes(record.step.type) && ended === "ended") return await this.takenOver(record, planRef);
      return ended === "none" ? "absent" : "over";
    } catch { /* Not provable now. */ }
    return uncertain;
  }

  /** The vault already shows what the step had to do. `elsewhere`: the note of a move left its path, and is not found again as it was. */
  private async reached(step: Step, planRef: string): Promise<boolean | "elsewhere"> {
    if (step.type === "ensure_folder") return false;
    // An absent note proves nothing: the person may have renamed it. Only the Bridge knows what went to the trash.
    if (step.type === "trash") return false;
    if (step.type === "move") {
      const [source, target] = await Promise.all([this.engine.read(step.from), this.engine.read(step.to)]);
      const same = async (note: { content: string } | undefined) => !!note && sameSeal(this.masked(note.content, await this.keys()), step.maskedSha256);
      if (source) return !target || await same(source) ? false : "elsewhere";
      const kept = this.store().imageText(operationOf(planRef), step.from);
      // Left empty by the stop, or written in since: the note has moved all the same.
      if (target && kept !== undefined && await this.recognised(kept, target.content, this.changeKeys(operationOf(planRef)))) return true;
      return await same(target) || "elsewhere";
    }
    const now = await this.engine.read(step.path), text = this.store().imageText(step.operationId, step.path);
    const keys = this.changeKeys(step.operationId);
    if (!now || text === undefined) return false;
    const given = withCurrentDates(text, now.content, keys), forms = [given, ...await this.engine.pluginForms(step.path, given)];
    return forms.some((form) => withoutDates(now.content, keys) === withoutDates(form, keys));
  }

  /** A request that reached Obsidian and is over, for a note created or put in the trash. Said once; the next call launches the step again. */
  private async takenOver({ step }: StepRecord, planRef: string): Promise<StepEnd> {
    const now = step.type === "recreate" ? await this.engine.read(step.path) : undefined;
    const kept = step.type === "recreate" ? this.store().imageText(step.operationId, step.path) : undefined;
    if (now && kept !== undefined && await this.recognised(kept, now.content, this.changeKeys((step as { operationId: string }).operationId))) return { state: "done", exact: false, changed: true, planRef };
    return { state: "refused", reasonCode: now ? "undo_path_taken" : step.type === "recreate" ? "undo_note_missing" : "undo_step_refused", planRef };
  }
  /** The note found at this path is that one, even written in or left empty since: every line of words it had is there. Otherwise nobody can tell. One that was empty had nothing to recognise: its path is all there is. */
  async recognised(kept: string, now: string, dateKeys: readonly string[]): Promise<boolean> {
    if (isBlank(now) || isBlank(kept)) return true;
    return [kept, ...await this.rewrittenForms(kept)].some((form) => stillSays(withoutDates(form, dateKeys), withoutDates(now, dateKeys)));
  }
  private changeKeys(operationId: string): string[] { return this.store().getChange(operationId)?.dateKeys ?? []; }
  private async keys(): Promise<string[]> { return this.engine.dateKeys(await this.engine.status()); }
  private masked(content: string, keys: readonly string[]): string { return maskedLinksSha256(withoutDates(content, keys)); }
  /** The seal of a move step: what the note says, its links and the dates of a plugin apart. Then the same once Obsidian has
   * written the header again: an earlier move of the group does it to repair a link there. */
  async sealMove(path: string): Promise<string | undefined> {
    const note = await this.engine.read(path);
    if (!note) return undefined;
    const keys = await this.keys();
    return [note.content, ...await this.rewrittenForms(note.content)].map((text) => this.masked(text, keys)).join(" ");
  }

  /** For the preview: the note says what it said, its links, the dates of a plugin and the layout of its header apart. */
  async sameButLinks(kept: string, now: string, dateKeys: readonly string[]): Promise<boolean> {
    return (await this.formsOf(kept, [now])).some((form) => this.masked(form, dateKeys) === this.masked(now, dateKeys));
  }
  /** The kept text, then the same with its header written again by Obsidian. It only does that to repair a link there: otherwise someone did it. */
  private async formsOf(kept: string, since: readonly string[]): Promise<string[]> {
    const links = (text: string) => headerLinks(text).join("\n");
    return [kept, ...since.some((text) => links(text) !== links(kept)) ? await this.rewrittenForms(kept) : []];
  }

  /** What Obsidian shows of the links once repaired, as the status of the move reports it. */
  private async awaitLinkRepair(planRef: string, files = 0): Promise<string | undefined> {
    const until = this.now() + nativeMoveRepairWindowMs(files);
    try {
      for (;;) {
        const { graph_postflight: seen } = await this.engine.operationStatus(planRef);
        if (seen !== "pending" || this.now() >= until) return seen;
        await this.sleep(100);
      }
    } catch { return undefined; }
  }

  /**
   * Obsidian was closed while it made this move: some notes follow it, others keep their link to the old path, one may be
   * empty. Calling again goes on. An undo gives their text back to the notes it knows, in later steps: only the others are seen here.
   */
  private async finishCutMove(runId: string, index: number, steps: readonly StepRecord[], record: StepRecord, step: MoveStep, planRef: string, until: number, execution: Execution): Promise<"done" | "later" | StepEnd> {
    const operation = operationOf(planRef), seq = this.store().getChange(operation)?.seq ?? 0;
    const given = new Set(steps.flatMap((other) => other.step.type === "restore_text" && !isCanvasPath(other.step.path) ? [other.step.path] : []));
    const images = this.store().imagePaths(operation).map((image) => image.path), unrepaired = new Set<string>(record.unrepaired), empty = new Set<string>(record.empty);
    try {
      for (const before of new Set(images.length ? images : [step.from, ...step.affects ?? []])) {
        const path = before === step.from ? step.to : before, kept = this.store().imageText(operation, before);
        if (given.has(path)) continue;
        for (let retry = 0; ; retry++) {
          if (this.now() > until) return "later";
          const now = await this.engine.read(path);
          // Renamed or deleted by someone since: its links were not repaired here, and that is said.
          if (!now) { unrepaired.add(path); break; }
          if (isCanvasPath(path)) { if (now.content === kept && now.content.includes(step.from)) unrepaired.add(path); break; }
          const fills = kept !== undefined && !isBlank(kept) && isBlank(now.content) && !this.emptiedByAi(path, seq);
          const { text: next, doubt } = await this.mended(fills ? this.lastText(path, seq) ?? kept : now.content, before, step, steps, kept);
          if (doubt) unrepaired.add(path);
          if (next === now.content) { if (this.staysEmpty(next, kept ?? "", path, seq)) empty.add(path); break; }
          const write = this.engine.restoreText({ path, text: next, expectedSha256: now.sha256 }), key = `undo:${runId}:${index}:links:${randomUUID()}`;
          const named = record.filled;
          // Recorded before the write: said even if this server stops just after it.
          if (fills) { record.filled = [...new Set([...named ?? [], path])]; execution.save(); }
          let receipt: UndoReceipt | undefined, refusal: unknown;
          try { receipt = await write.plan(key); execution.sent = index; receipt = await write.apply(receipt.planRef, key); }
          catch (error) { if (isUnavailable(error) || reasonOf(error) === "disk_full") throw error; refusal = error; }
          if (receipt?.outcome === "committed" || (receipt && !settledWithoutEffect(receipt.outcome) && (await this.engine.read(path))?.content !== now.content)) break;
          record.filled = named;
          // Someone wrote in between: read again. Otherwise the note stays as it is, and is named.
          if (retry >= CONFLICT_RETRIES || (refusal && reasonOf(refusal) !== CONTENT_CHANGED && reasonOf(refusal) !== "undo_note_changed")) { (fills ? empty : unrepaired).add(path); break; }
          await this.sleep(150 * (retry + 1));
        }
      }
    } catch (error) {
      if (isUnavailable(error)) return { state: "uncertain", reasonCode: "undo_requires_obsidian", planRef };
      throw error;
    }
    record.unrepaired = unrepaired.size ? [...unrepaired] : undefined;
    record.empty = empty.size ? [...empty] : undefined;
    return "done";
  }
  /**
   * After a cut move. A link that leads somewhere is never touched: only one that leads nowhere, and that could mean no note but the
   * moved one, is written again. `doubt`: another link may no longer lead where it did. It stays as it is, and the note is named.
   */
  private async mended(text: string, before: string, step: MoveStep, steps: readonly StepRecord[], kept = ""): Promise<{ text: string; doubt: boolean }> {
    const source = before === step.from ? step.to : before, meant = (link: string) => asksFor(link, step.from, before);
    const shared = (link: string) => steps.some(({ step: other }) => other.type === "move" && other.from !== step.from && asksFor(link, other.from, before));
    // The moved note itself: a relative link of its own starts from another folder now.
    const place = (link: string) => source === step.to && /^\.\.?\//u.test(link) ? path.join(path.dirname(before), link).replace(/\.md$/iu, "") : undefined;
    const links = [...new Set(linkTargets(text))].filter((target) => linkPath(target) && (meant(linkPath(target)) || asksFor(linkPath(target), step.to, source) || place(linkPath(target))));
    if (links.length === 0) return { text, doubt: false };
    const full = step.to.replace(/\.md$/iu, ""), name = full.slice(full.lastIndexOf("/") + 1);
    const asked = [...new Set([name, full, ...links.map(linkPath).flatMap((link) => [link, place(link) ?? link])])];
    const answers = await this.engine.resolveLinks(source, asked), leads = answersOf(asked, answers);
    if (!answers) return { text, doubt: true };
    const old = new Set(linkTargets(kept).map(linkPath)), paths = new Map<string, string>();
    let doubt = false;
    for (const target of links) {
      const link = linkPath(target), now = leads(link), was = place(link);
      if (was !== undefined && !meant(link)) doubt ||= !!leads(was) && leads(was) !== now;
      // Written before the move, it may have meant another note of this name: one it cites beside the moved one, by its path.
      else if (now === step.to) doubt ||= old.has(link) && (!meant(link) || !!step.others?.includes(before) || (!link.includes("/") && [...old].some((other) => other.includes("/") && meant(other))));
      else if (meant(link)) {
        // The name alone only when no other note is known to have it.
        const spelled = now === null && !shared(link) ? (link.includes("/") || step.others?.length || old.has(name) ? [full] : [name, full]).find((form) => leads(form) === step.to) : undefined;
        if (spelled === undefined) doubt = true; else paths.set(target, spelled);
      }
    }
    const next = paths.size ? respellLinks(text, paths) : text;
    return { text: next ?? text, doubt: doubt || next === undefined };
  }
  /** The last change made here to this note, after `seq`, left it empty: an AI did it, nobody has to guess. */
  private emptiedByAi(path: string, seq: number): boolean {
    for (const change of this.store().changes()) {
      if (change.seq <= seq) return false;
      if (change.path === path && change.kind === "edit" && change.outcome === "committed") return unchangedSince("", change);
    }
    return false;
  }
  /**
   * The text this note had just before the last write made here after `seq`, when nothing says that this write was finished: it
   * holds what someone wrote since the move, which the text kept by the move does not.
   */
  private lastText(path: string, seq: number): string | undefined {
    for (const change of this.store().changes()) {
      if (change.seq <= seq) return undefined;
      if (change.path !== path || change.kind !== "edit" || change.outcome === "not_applied") continue;
      const text = wentToItsEnd(change) ? undefined : this.store().imageText(change.operationId, path);
      return text === undefined || isBlank(text) ? undefined : text;
    }
    return undefined;
  }
  /** A note of a move that Obsidian did not finish, or of a write it did not finish, was left empty: its kept text comes back. */
  leftEmpty(now: string, kept: string, path: string, change: StoredChange, interrupted = false): boolean {
    return isBlank(now) && !isBlank(kept) && (interrupted || (change.kind === "move" && !wentToItsEnd(change))) && !this.emptiedByAi(path, change.seq);
  }

  /** Left empty, while a text of this note is kept here and no AI emptied it: never passed over in silence. */
  private staysEmpty(now: string, kept: string, path: string, seq: number): boolean {
    if (!isBlank(now) || this.emptiedByAi(path, isBlank(kept) ? 0 : seq)) return false;
    return !isBlank(kept) || [...this.store().changes()].some((change) => !isBlank(this.store().imageText(change.operationId, path) ?? ""));
  }

  private async prepare({ step, interrupted, landed }: StepRecord, steps: readonly StepRecord[]): Promise<Prepared | StepEnd> {
    if (step.type === "ensure_folder") return refuse("undo_step_refused", {}, "Folders are not created here.");
    if (step.type === "move") {
      const now = await this.sealMove(step.from);
      if (now === undefined) return { state: "refused", reasonCode: "undo_note_missing" };
      if (!sameSeal(now, step.maskedSha256)) return { state: "refused", reasonCode: "undo_note_changed" };
      return { operation: this.engine.move(step.from, step.to) };
    }
    const change = this.store().getChange(step.operationId);
    if (!change) return { state: "refused", reasonCode: "undo_text_expired" };
    if (step.type === "trash") {
      const now = await this.engine.read(step.path);
      if (!now) return { state: "refused", reasonCode: "undo_note_missing" };
      if (!unchangedSince(now.content, change)) return { state: "refused", reasonCode: "undo_note_changed" };
      return { operation: this.engine.trash(step.path, now.content) };
    }
    const kept = this.store().imageText(step.operationId, step.path);
    if (kept === undefined) return { state: "refused", reasonCode: "undo_text_expired" };
    if (step.type === "recreate" && landed) {
      // Given back before the answer was lost, then written in.
      const there = await this.engine.read(step.path);
      if (there && await this.recognised(kept, there.content, change.dateKeys)) return { state: "done", exact: false, changed: true };
    }
    if (step.type === "recreate") assertNoTemplateCodeCopied(kept);
    if (step.type === "recreate") return { operation: this.engine.recreate(step.path, kept, change.dateKeys), ...(await this.reformats(step.path, kept)) };

    const now = await this.engine.read(step.path);
    // Obsidian repaired this Canvas when the notes moved back. It is not written again: it says whether it is the same.
    if (isCanvasPath(step.path)) return now ? { state: "done", exact: now.content === kept } : { state: "done", exact: false, changed: true };
    // A citing note moved or deleted since: the move itself is undone, only this text is not given back.
    if (!now) return change.kind === "move" || landed ? { state: "done", exact: false, changed: true } : { state: "refused", reasonCode: "undo_note_missing" };
    const before = this.textsBefore(step.path, steps), cut = before.find((text) => text.cut && !isBlank(text.text));
    // An empty note holds nothing to lose: its text comes back, and the answer says so. What someone wrote in it since the change comes back too.
    const fills = cut && isBlank(now.content) && !isBlank(kept) ? !this.emptiedByAi(step.path, cut.seq) : this.leftEmpty(now.content, kept, step.path, change, interrupted);
    const said = fills ? this.lastText(step.path, cut?.seq ?? change.seq) ?? cut?.text ?? kept : now.content;
    // A note given back by an undo is judged as one seen by a move: the moves of this run may have made Obsidian repair its links.
    if (change.kind !== "move" && !fills && !steps.some((record) => record.step.type === "move")) {
      if (!unchangedSince(now.content, change)) return landed ? { state: "done", exact: false, changed: true } : { state: "refused", reasonCode: "undo_note_changed" };
    } else if (isBlank(kept) || !await this.givesBack(kept, said, step.path, change, steps, before)) {
      // Someone wrote in it: their text stays. Only what a stop left behind is finished.
      let text = !fills && change.kind === "move" && !wentToItsEnd(change) && !steps.some(stoppedAt) ? await this.untouchedLinks(kept, said, before.at(-1)?.text, change.dateKeys) : said, doubt = false;
      if (fills || steps.some((record) => record.cut)) for (const { step: move } of steps) if (move.type === "move") {
        const end = await this.mended(text, step.path === move.to ? move.from : step.path, move, steps, before[0]?.text);
        text = end.text; doubt ||= end.doubt;
      }
      const end = { exact: false, ...(landed || change.kind !== "move" ? { changed: true } : {}), ...(doubt ? { unrepaired: [step.path] } : {}), ...(this.staysEmpty(text, kept, step.path, change.seq) ? { empty: [step.path] } : {}) };
      return text === now.content ? { state: "done", ...end } : { operation: this.engine.restoreText({ path: step.path, text, expectedSha256: now.sha256 }), fills, ...end };
    }
    const text = withCurrentDates(kept, now.content, change.dateKeys);
    if (text === now.content) return { state: "done", exact: true };
    return { operation: this.engine.restoreText({ path: step.path, text, expectedSha256: now.sha256 }), exact: true, fills, ...(await this.reformats(step.path, text)) };
  }
  /** Nobody wrote in the note, as far as the texts tell: its kept text may come back. */
  private async givesBack(kept: string, now: string, path: string, change: StoredChange, steps: readonly StepRecord[], before: readonly { text: string; seq: number }[]): Promise<boolean> {
    const texts = before.map(({ text }) => text), first = before.at(-1), dateKeys = change.dateKeys;
    if (await this.onlyLinksDiffer(kept, now, path, dateKeys, steps, texts)) return true;
    if (!first || !await this.onlyLinksDiffer(first.text, now, path, dateKeys, steps, texts)) return false;
    // Before this run it was still what our last write left there, with the same words: nobody changed a link or the header in between.
    const ours = [...this.store().changes()].find((last) => last.seq < first.seq && last.kind === "edit" && last.path === this.formerPath(path, steps) && last.outcome === "committed");
    if (!ours || !unchangedSince(first.text, ours)) return false;
    const [wanted, had] = await Promise.all([kept, first.text].map(async (text) => [text, ...await this.rewrittenForms(text)].map((form) => this.masked(form, dateKeys))));
    return wanted.some((form) => had.includes(form));
  }
  /**
   * The move that is undone stopped before it repaired this note, and someone wrote in it since without touching its links: just before
   * this run they were spelled as in the kept text. Those that the moves of this run made Obsidian write in full, for another note of the
   * same name, are spelled again as that person left them. Any other link stays as it is now.
   */
  private async untouchedLinks(kept: string, now: string, first: string | undefined, dateKeys: readonly string[]): Promise<string> {
    const known = first === undefined ? [] : (await this.formsOf(kept, [first])).flatMap((form) => lineLinkPairs(form, first));
    if (first === undefined || !known.length || known.some((pair) => pair.kept !== pair.now)) return now;
    const untouched = new Set(known.map(({ index }) => index));
    for (const form of await this.formsOf(first, [now])) {
      const pairs = linkSpellingPairs(withoutDates(form, dateKeys), withoutDates(now, dateKeys));
      const theirs = pairs?.filter((pair) => !untouched.has(pair.index) || !endsLike(pair.kept, linkPath(pair.now)));
      if (pairs && theirs && theirs.length < pairs.length) return withCurrentDates(withLinks(first, theirs), now, dateKeys);
    }
    return now;
  }
  /** Where the note was before the moves of this run. */
  private formerPath(path: string, steps: readonly StepRecord[]): string {
    return steps.reduceRight((at, { step }) => step.type === "move" && step.to === at ? step.from : at, path);
  }
  /** What this note said just before each move of this run, the last one first: kept to be able to take the run back. */
  private textsBefore(path: string, steps: readonly StepRecord[]): { text: string; seq: number; cut: boolean }[] {
    const found: { text: string; seq: number; cut: boolean }[] = [];
    let at = path;
    for (const record of [...steps].reverse()) if (record.step.type === "move") {
      if (record.step.to === at) at = record.step.from;
      for (const planRef of [...(record.planRef ? [record.planRef] : []), ...record.earlier ?? []]) {
        const text = this.store().imageText(operationOf(planRef), at), seq = this.store().getChange(operationOf(planRef))?.seq;
        if (text !== undefined && seq !== undefined) found.push({ text, seq, cut: record.cut === true });
      }
    }
    return found;
  }
  /** Attempts of this same move made before it, that Obsidian did not finish: the texts kept by the first one are the oldest. */
  earlierAttempts(change: StoredChange): string[] {
    const run = change.runId === null ? undefined : this.store().getRun(change.runId);
    const record = run && (JSON.parse(run.steps) as StepRecord[]).find(({ planRef }) => planRef && planRef === change.changeRef);
    return (record?.earlier ?? []).map(operationOf);
  }
  /** Obsidian or the server stopped during this run, during another one that took the same change back, or during what it takes back, however far back. */
  private afterStop({ changeRef }: Pick<StoredRun, "changeRef">, steps: readonly StepRecord[]): boolean {
    const origin = changeRef ? this.store().getRun(operationOf(changeRef)) : undefined;
    if (origin && this.afterStop(origin, JSON.parse(origin.steps) as StepRecord[])) return true;
    return [...steps, ...changeRef ? this.store().runsOfChange(changeRef).flatMap((run) => JSON.parse(run.steps) as StepRecord[]) : []].some((record) => {
      const change = record.step.type === "restore_text" ? this.store().getChange(record.step.operationId) : undefined;
      return stoppedAt(record) || (change?.kind === "move" && !wentToItsEnd(change));
    });
  }
  /** Until these notes are read again, a run whose steps are all done is not finished. */
  private owesReview(run: Pick<StoredRun, "changeRef">, steps: readonly StepRecord[]): boolean {
    return steps.some(({ step }) => step.type === "restore_text") && this.afterStop(run, steps);
  }
  /** After a stop, no step is believed: each note is read again, and named for what it says and for where its links lead. */
  private async review(steps: readonly StepRecord[]): Promise<void> {
    for (const record of steps) {
      const { step } = record;
      if (step.type !== "restore_text" || isCanvasPath(step.path)) continue;
      const kept = this.store().imageText(step.operationId, step.path), now = await this.engine.read(step.path), believed = record.exact !== false;
      if (kept === undefined) continue;
      const exact = await this.reached(step, "") === true, empty = !exact && !!now && this.staysEmpty(now.content, kept, step.path, this.store().getChange(step.operationId)?.seq ?? 0);
      const astray = !exact && !!now && !isBlank(now.content) && await this.linksAstray(kept, now.content, step.path);
      // It was empty, and is not emptied again: what it said just before this run tells whether someone wrote in it since.
      const before = isBlank(kept) ? this.textsBefore(step.path, steps).at(-1)?.text : undefined, same = !!now && before !== undefined && await this.sameButLinks(before, now.content, this.changeKeys(step.operationId));
      if (same) record.filled = [step.path];
      Object.assign(record, { exact, empty: empty ? [step.path] : undefined, unrepaired: !exact && !empty && (astray || record.unrepaired?.length) ? [step.path] : undefined, changed: !exact && !same && (believed || record.changed) ? true : undefined });
    }
  }
  /** A link of the kept text leads, or may lead, elsewhere now. Lines that someone added or changed are theirs. */
  private async linksAstray(kept: string, now: string, source: string): Promise<boolean> {
    const pairs = (await this.formsOf(kept, [now])).flatMap((form) => lineLinkPairs(form, now)).filter((pair) => pair.kept !== pair.now).map((pair) => [linkPath(pair.kept), linkPath(pair.now)]);
    const asked = [...new Set(pairs.flat())], answers = asked.length ? await this.engine.resolveLinks(source, asked).catch((error) => { if (isUnavailable(error)) throw error; return undefined; }) : undefined;
    const leads = answersOf(asked, answers);
    return pairs.some(([before, after]) => before !== after && (!leads(before) || leads(before) !== leads(after)));
  }
  private async reformats(path: string, text: string): Promise<{ reformatted?: true }> {
    return (await this.engine.pluginForms(path, text)).length ? { reformatted: true } : {};
  }

  /**
   * The kept text may replace the current one only if every difference is a link, and that link is one a move of this run explains: it
   * leads where the kept one leads, or both mean the moved note (the kept one also when it led nowhere until that note took the name it
   * asks for), the current one as it was before this run (`before`) or as Obsidian repaired it, or Obsidian only wrote it in full during
   * this run because another note took its name: a link already written so before may have been chosen by someone. Obsidian also writes a
   * whole header again to repair a link there (`formsOf`): comments, spacing and CRLF lost that way come back.
   */
  private async onlyLinksDiffer(kept: string, now: string, source: string, dateKeys: readonly string[], steps: readonly StepRecord[], before: readonly string[]): Promise<boolean> {
    const current = withoutDates(now, dateKeys), moves = steps.flatMap(({ step }) => step.type === "move" ? [step] : []);
    let pairs: ReturnType<typeof linkSpellingPairs>;
    for (const form of await this.formsOf(kept, [now, ...before])) if ((pairs = linkSpellingPairs(withoutDates(form, dateKeys), current))) break;
    if (!pairs?.length) return pairs !== undefined;
    const former = this.formerPath(source, steps), place = (link: string) => path.join(path.dirname(former), link).replace(/\.md$/iu, "");
    const earlier = before.map((text) => linkTargets(withoutDates(text, dateKeys)).map(linkPath)).filter((links) => links.length === linkTargets(current).length);
    const asked = [...new Set(pairs.flatMap((pair) => [linkPath(pair.kept), linkPath(pair.now), ...(former === source ? [] : [place(linkPath(pair.now))])]))];
    // Obsidian answers for itself. Without it, only a spelled-out path is certain.
    const answers = await this.engine.resolveLinks(source, asked).catch(() => undefined), leads = answersOf(asked, answers);
    // The moved note may be away for now: a link that leads nowhere and asks for its place means it.
    const leadsTo = (link: string, note: string) => answers ? leads(link) === note || (leads(link) === null && asksFor(link, note, source)) : spellsPath(link, note, source);
    // Obsidian writes in full a link that waited for a name only when a second note takes that name, and it writes the first one that took it
    // (the moves are undone last first). Any other full path was chosen by someone.
    const waited = (link: string, at: number) => leads(link) === null && moves.some((move, other) => other < at && asksFor(link, move.from, former)) && !moves.some((move, other) => other > at && asksFor(link, move.from, former));
    return pairs.every(({ index, ...pair }) => {
      const wanted = linkPath(pair.kept), link = linkPath(pair.now), there = leads(link), had = earlier.map((links) => links[index]);
      // The very path of another note: someone chose that note after the move, Obsidian never writes it for the moved one.
      const chosen = (move: MoveStep) => !!there && there !== move.from && there.toLowerCase() === `${link.replace(/\.md$/iu, "")}.md`.toLowerCase();
      return (!!there && there === leads(wanted)) || (former !== source && /^\.\.?\//u.test(link) && !!leads(place(link)) && leads(place(link)) === leads(wanted)) ||
        moves.some((move, at) => (leadsTo(wanted, move.to) || ((had.includes(wanted) || waited(wanted, at)) && asksFor(wanted, move.from, former))) && (leadsTo(link, move.to) || (had.includes(link) && asksFor(link, move.from, former) && !chosen(move)))) ||
        (!!there && had.includes(wanted) && asksFor(wanted, there, source));
    });
  }
  /** A kept header that is not valid YAML is never written again by Obsidian. */
  private async rewrittenForms(kept: string): Promise<string[]> {
    try { return await this.engine.rewrittenForms(kept); } catch (error) {
      if (isUnavailable(error)) throw error;
      return [];
    }
  }
}

/** Where each of these links leads, as Obsidian answered. */
const answersOf = (asked: readonly string[], answers: readonly (string | null)[] | undefined) => {
  const known = new Map(asked.map((link, index) => [link, answers?.[index]]));
  return (link: string) => known.get(link);
};
/** The note as it is now is one of the forms the seal allows. */
export const sameSeal = (now: string | undefined, seal: string) => now !== undefined && seal.split(" ").includes(now.split(" ")[0]);

/** Obsidian or the server stopped while this step was made. */
const stoppedAt = ({ stopped, interrupted, cut, earlier }: StepRecord) => !!(stopped || interrupted || cut || earlier?.length);
/** Obsidian said that this move was finished. Without that, it may have been closed while it repaired the links. */
const wentToItsEnd = (change: StoredChange) => change.outcome === "committed";
/** The change a governed operation recorded before its effect. */
const operationOf = (planRef: string) => planRef.slice(planRef.lastIndexOf(":") + 1);
const UNREADABLE_HEADER = new Set(["frontmatter_envelope_invalid", "invalid_frontmatter"]);
/** What a stop of Obsidian or of the machine leaves of a file it was writing. */
export const isBlank = (text: string) => /^\0*$/u.test(text);

/** The note is still what the write left, the dates of a plugin apart. */
export function unchangedSince(content: string, change: { afterUndatedSha256: string | null; dateKeys: readonly string[] }): boolean {
  return change.afterUndatedSha256 !== null && change.afterUndatedSha256.split(" ").includes(textSha256(withoutDates(content, change.dateKeys)));
}
