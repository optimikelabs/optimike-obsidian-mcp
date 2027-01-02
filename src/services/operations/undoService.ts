import { config } from "../../config/index.js";
import { askForHeldPath } from "../nativeNoteMoveRefusals.js";
import { noteNameFoldKey } from "../noteNameRules.js";
import { isWriteSwitchRefusalCode } from "../writeSwitchRefusals.js";
import { assertNoTemplateCodeCopied } from "../deniedFolders.js";
import { maskedLinksSha256 } from "./linkForms.js";
import { NamesTaken, sameNamePaths } from "./namesTaken.js";
import { MOVE_BATCH_PREFIX, RUN_PREFIXES, UNDO_CONTRACT_VERSION, UNDO_PREFIX, type RunView, type Step, type UndoReasonCode } from "./undoContract.js";
import { isUnavailable, reasonOf, type UndoEngine } from "./undoEngine.js";
import { EARLIER_CHANGES_LOST, type UndoRecorder } from "./undoRecorder.js";
import { capability, isServerModeRefusal, permissionMessage, settingName, type Grant } from "./undoPermission.js";
import { refuseUndo as refuse, type UndoFacts } from "./undoRefusal.js";
import { arrived, isBlank, RUN_PLAN_LIFETIME_MS, unchangedSince, UndoRunner } from "./undoRunner.js";
import type { StoredChange, StoredRun, UndoStore } from "./undoStore.js";
import { withoutDates } from "./undoText.js";

/** An apply gives the hand back after this long; the same call resumes. */
const APPLY_BUDGET_MS = 20_000;
const RUN_REFERENCE = new RegExp(`^(${UNDO_PREFIX}|${MOVE_BATCH_PREFIX})([0-9a-f-]{36})$`, "u");

function refusePermission(grant: Grant | "server"): never {
  const setting = settingName(grant);
  refuse("undo_permission_missing", { setting }, permissionMessage(setting));
}

export type UndoWarning = { code: "content_changed_since_move" | "incoming_links_will_break" | "links_repaired_not_exact" | "copy_stays_in_trash" | "file_dates_not_restored" | "header_reformatted_by_date_plugin" | "created_folders_stay" | "empty_notes_get_text_back"; paths?: string[] };
export type ChangeView = {
  changeRef: string | null; kind: string; tool: string; paths: string[]; noteCount: number; at: string; thisConnection: boolean;
  undo: { state: "kept" | "unavailable"; reasonCode?: string }; undoneBy: string | null; undoOf: string | null;
  /** A batch of moves with notes left to move, or an undo that was started and has steps left. */
  unfinished?: true;
};

const pathsOf = (change: StoredChange) => [change.path, change.newPath, ...change.otherPaths].filter((path): path is string => path !== null);
const unique = <T>(values: readonly T[]) => [...new Set(values)];

/** Undo, redo and the list of changes. Reads the kept texts; every write goes through the runner. */
export class UndoService {
  readonly runner: UndoRunner;
  constructor(private readonly recorder: UndoRecorder, private readonly engine: UndoEngine, private readonly now: () => number = Date.now) {
    this.runner = new UndoRunner(() => recorder.store, engine, (path) => recorder.isDenied(path), now);
  }
  private get store(): UndoStore { return this.recorder.store; }

  // --- Reading ----------------------------------------------------------------------------------------------------

  /** The finished undo of a change that has not itself been undone since. */
  private undoneBy(changeRef: string): StoredRun | undefined {
    return this.store.runsOfChange(changeRef).find((run) => run.kind === "undo" && this.wrote(run) && !this.undoneBy(RUN_PREFIXES.undo + run.runId));
  }
  assertNotUndone(changeRef: string): void {
    const undone = this.undoneBy(changeRef);
    if (!undone) return;
    const planRef = UNDO_PREFIX + undone.runId;
    if (undone.state === "done") refuse("undo_already_undone", { redoRef: planRef });
    refuse("undo_already_undone", { redoRef: planRef, planRef },
      "The undo of this change was started and is not finished. To finish it, call obsidian_undo_apply with this planRef and any idempotencyKey: the steps done are not repeated. To bring the change back instead, undo redoRef.");
  }
  /**
   * An undo or a batch called again after something took it back, even by half, would move the notes once more over that.
   * A run that was taken back and then wholly brought back may go on.
   */
  assertNotOvertaken(planRef: string): void {
    const later = this.takenBackBy(planRef);
    if (!later) return;
    const ref = UNDO_PREFIX + later.runId, changeRef = this.store.getRun(planRef.slice(planRef.lastIndexOf(":") + 1))?.changeRef;
    if (later.state !== "done") refuse("undo_already_undone", { planRef: ref },
      "This was itself undone since, and that later undo is not finished. Nothing was written now. To finish it, call obsidian_undo_apply with this planRef and any idempotencyKey.");
    refuse("undo_already_undone", { redoRef: ref, ...(changeRef ? { changeRef } : {}) },
      `This was itself undone since. Nothing was written now.${changeRef ? " To undo the original change again, call obsidian_undo_plan with this changeRef and a new idempotencyKey." : " To bring it back, undo redoRef."}`);
  }
  private takenBackBy(reference: string): StoredRun | undefined {
    for (const run of this.store.runsOfChange(reference)) {
      // Begun and not finished, it may have written without an answer: that counts too.
      if (run.kind !== "undo" || !(this.wrote(run) || this.store.changesOfRun(run.runId).some((change) => change.outcome !== "not_applied"))) continue;
      const again = this.takenBackBy(UNDO_PREFIX + run.runId);
      if (!again) return run;
      // Taken back in its turn: only once that is finished does nothing of it remain.
      if (again.state !== "done") return again;
    }
    return undefined;
  }
  isUndone(changeRef: string): boolean { return this.undoneBy(changeRef) !== undefined; }
  private wrote(run: StoredRun): boolean {
    return run.state === "done" || this.store.changesOfRun(run.runId).some((change) => change.outcome === "committed");
  }

  list(input: { path?: string; limit?: number }, connection: string | undefined): { contractVersion: 1; changes: ChangeView[]; truncated: boolean; nextAction: string; undoNotice?: string } {
    const limit = input.limit ?? 10, views: ChangeView[] = [], seen = new Set<string>();
    let truncated = false, mineBeyond = false;
    for (const change of this.store.changes()) {
      if (change.outcome === "not_applied" || (change.runId !== null && seen.has(change.runId))) continue;
      const run = change.runId === null ? undefined : this.store.getRun(change.runId);
      if (run) seen.add(run.runId);
      const members = run ? this.store.changesOfRun(run.runId).filter((item) => item.outcome !== "not_applied") : [change];
      const paths = unique(members.flatMap(pathsOf));
      if (paths.some((path) => this.recorder.isDenied(path)) || (input.path !== undefined && !paths.includes(input.path))) continue;
      const changeRef = run ? RUN_PREFIXES[run.kind] + run.runId : change.changeRef;
      const thisConnection = connection !== undefined && members.some((item) => item.connection === connection);
      if (views.length === limit) {
        truncated = true;
        // A second candidate left out of the page still makes the request ambiguous.
        if (thisConnection && (changeRef === null || !this.undoneBy(changeRef))) mineBeyond = true;
        if (mineBeyond || connection === undefined) break;
        continue;
      }
      const reasonCode = members.map((item) => this.unavailable(item)).find((reason) => reason !== undefined);
      const undone = changeRef === null ? undefined : this.undoneBy(changeRef);
      views.push({ changeRef: change.kind === "other" ? null : changeRef, kind: run ? run.kind === "undo" ? "undo" : "moves" : change.kind, tool: run?.kind === "undo" ? "obsidian_undo" : change.tool,
        paths: paths.slice(0, 20), noteCount: run ? unique(members.map((item) => item.path)).length : change.kind === "other" ? paths.length : 1,
        at: new Date(change.at).toISOString(), thisConnection,
        undo: reasonCode ? { state: "unavailable", reasonCode } : { state: "kept" },
        undoneBy: undone ? UNDO_PREFIX + undone.runId : null, undoOf: run?.changeRef ?? null, ...(run && run.state !== "done" && !undone ? { unfinished: true as const } : {}) });
    }
    // An undo left alone is not proposed: "undo that", said again, would bring the mistake back.
    const mine = views.filter((view) => view.thisConnection && view.undoneBy === null);
    return { contractVersion: UNDO_CONTRACT_VERSION, changes: views, truncated, ...(this.store.earlierLost ? { undoNotice: EARLIER_CHANGES_LOST } : {}), nextAction: views.length === 0 ? "none"
      : mine.length === 1 && !mineBeyond && mine[0].undo.state === "kept" && mine[0].kind !== "undo" ? "obsidian_undo_plan" : "ask_person" };
  }

  private unavailable(change: StoredChange): string | undefined {
    if (change.kind === "other") return "undo_not_recorded";
    if (change.kind === "create" || change.kind === "move") return undefined;
    return change.unavailableReason ?? (this.store.imagePaths(change.operationId).length === 0 ? "undo_text_expired" : undefined);
  }

  private runId(planRef: string): string {
    const match = RUN_REFERENCE.exec(planRef);
    return match?.[1] === UNDO_PREFIX ? match[2] : refuse("undo_plan_unavailable");
  }
  view(planRef: string): Promise<RunView> { return this.runner.view(this.runId(planRef)); }
  async apply(planRef: string, key: string): Promise<RunView> {
    const runId = this.runId(planRef);
    await this.runner.view(runId); // A reference that no longer exists, or that touches a closed folder, says only that.
    this.assertNotOvertaken(planRef);
    return this.runner.run(runId, key, APPLY_BUDGET_MS);
  }

  // --- Preview ----------------------------------------------------------------------------------------------------

  async plan(changeRef: string, key: string) {
    const known = this.runner.existing("undo", key, changeRef);
    if (known) {
      if (known.state === "planned" && this.now() - known.createdAt > RUN_PLAN_LIFETIME_MS) return refuse("undo_plan_unavailable");
      return this.preview(this.runner.viewOf(known), [], known.createdAt);
    }
    this.assertNotUndone(changeRef);
    const changes = this.changesOf(changeRef);

    let status: unknown;
    try { status = await this.engine.status(); } catch { return refuse("undo_requires_obsidian"); }
    const warnings: UndoWarning[] = [];
    let steps: Step[];
    try {
      const applied: StoredChange[] = [];
      // A note that a move of the group rewrote gets the text kept by that move: what became of a later write on it changes nothing.
      const moved = changes.filter((change) => change.kind === "move" && change.outcome !== "not_applied");
      const covered = (change: StoredChange) => change.kind === "edit" && moved.some((move) => move.seq < change.seq &&
        (move.newPath === change.path || this.store.imagePaths(move.operationId).some((image) => image.path === change.path)));
      for (const change of changes) if (covered(change) || await this.wasApplied(change).catch((error) => this.uncertainStep(error, changeRef, change))) applied.push(change);
      if (applied.length === 0) refuse("undo_not_applied");
      steps = await this.steps(applied, status, warnings);
      if (steps.length === 0) refuse("undo_text_expired");
    } catch (error) {
      if (isUnavailable(error) && !reasonOf(error)?.startsWith("undo_")) return refuse("undo_requires_obsidian");
      throw error;
    }
    const reformatted: string[] = [];
    for (const step of steps) if (step.type === "restore_text" || step.type === "recreate") {
      const text = this.store.imageText(step.operationId, step.path);
      if (text !== undefined && (await this.engine.pluginForms(step.path, text)).length) reformatted.push(step.path);
    }
    if (reformatted.length) warnings.push({ code: "header_reformatted_by_date_plugin", paths: reformatted });
    return this.preview(this.runner.seal("undo", key, steps, changeRef), warnings, this.now());
  }

  private preview(view: RunView, warnings: UndoWarning[], createdAt: number) {
    const run = this.store.getRun(this.runId(view.planRef)) ?? refuse("undo_plan_unavailable");
    // Not only the notes whose text is given back: also those Obsidian rewrites because they link to a moved note.
    return { ...view, warnings, affectedPaths: unique(this.runner.pathsOf(run)), ...sameNamePaths((JSON.parse(run.steps) as { step: Step }[]).map(({ step }) => step)),
      expiresAt: new Date(createdAt + RUN_PLAN_LIFETIME_MS).toISOString(), nextAction: view.nextAction === "apply" ? "obsidian_undo_apply" : view.nextAction };
  }

  private changesOf(changeRef: string): StoredChange[] {
    const run = RUN_REFERENCE.exec(changeRef);
    let changes: StoredChange[];
    if (run) {
      const stored = this.store.getRun(run[2]);
      if (!stored || RUN_PREFIXES[stored.kind] !== run[1]) refuse("undo_not_recorded");
      // Still being executed: what it will have done is not known yet.
      if (stored!.leaseUntil > this.now()) refuse("undo_origin_uncertain", { planRef: changeRef });
      // A step taken back on its own is not taken back twice.
      changes = this.store.changesOfRun(run[2]).filter((change) => change.changeRef === null || !this.undoneBy(change.changeRef));
      if (changes.length === 0) refuse("undo_not_applied");
    } else {
      const change = this.store.getChange(changeRef.slice(changeRef.lastIndexOf(":") + 1)) ?? this.store.getChange(changeRef);
      if (!change || change.changeRef !== changeRef || change.kind === "other") refuse("undo_not_recorded", change ? { tool: change.tool } : {});
      // One move of a batch that was taken back as a whole.
      const group = change!.runId === null ? undefined : this.store.getRun(change!.runId);
      if (group?.kind === "moves") {
        this.assertNotUndone(RUN_PREFIXES.moves + group.runId);
        if (group.leaseUntil > this.now()) refuse("undo_origin_uncertain", { planRef: RUN_PREFIXES.moves + group.runId });
      }
      changes = [change!];
    }
    if (changes.flatMap(pathsOf).some((path) => this.recorder.isDenied(path))) refuse("undo_not_recorded");
    return changes;
  }

  private async wasApplied(change: StoredChange): Promise<boolean> {
    if (change.outcome === "committed") return true;
    if (change.outcome === "not_applied") return false;
    // Obsidian closed before answering: the receipt will never know, but the run that made this change has since found the note where it belongs.
    const run = change.runId === null ? undefined : this.store.getRun(change.runId);
    if (run && this.runner.viewOf(run).steps.some((step) => step.state === "done" && step.planRef === change.changeRef)) return true;
    let outcome: string | null = null, phase = "";
    try { ({ outcome, phase } = await this.engine.operationStatus(change.changeRef!)); } catch { /* The note itself may answer. */ }
    if (outcome === "committed") return true;
    if (["rejected", "conflict", "failed", "expired"].includes(outcome ?? "") || phase === "planned") return false;
    if (change.kind === "edit" || change.kind === "create") {
      const now = await this.engine.read(change.path!);
      const kept = this.store.imageText(change.operationId, change.path!);
      const undated = (text: string) => withoutDates(text, change.dateKeys);
      if (now && unchangedSince(now.content, change) && now.content !== kept) return true;
      // Written or not, someone wrote after it: the text of the note is theirs.
      if (now && (kept === undefined || undated(now.content) !== undated(kept))) refuse("undo_note_changed", this.laterChanges([change.path!], change.seq));
    }
    // Obsidian closed in the middle of this move: the note left its path and is at the new one, as it was or written in since. What was kept gives the rest back.
    if (change.kind === "move" && outcome === "outcome_unknown" && !await this.engine.read(change.path!)) {
      const now = await this.engine.read(change.newPath!), kept = this.store.imageText(change.operationId, change.path!);
      const said = (text: string) => maskedLinksSha256(withoutDates(text, change.dateKeys));
      if (now && kept !== undefined && (said(now.content) === said(kept) || arrived(kept, now.content))) return true;
    }
    return refuse("undo_origin_uncertain", { statusTool: `${change.tool}_status`, planRef: change.changeRef! });
  }

  /** Asking for the state of this step again would answer the same: a batch says which note it is, and that the others are free. */
  private uncertainStep(error: unknown, changeRef: string, change: StoredChange): never {
    if (!changeRef.startsWith(MOVE_BATCH_PREFIX) || reasonOf(error) !== "undo_origin_uncertain") throw error;
    return refuse("undo_origin_uncertain", { statusTool: "obsidian_note_move_status", planRef: changeRef, path: change.path!, newPath: change.newPath! },
      "It is not known whether one note of this batch was moved, so the batch cannot be undone as a whole. Nothing was written. Undo the other notes one by one, last one first, with the planRef of each done step (obsidian_note_move_status of the batch gives them). For the note in path and newPath, look where it is and ask the person.");
  }

  /** Our changes made after `seq` on the same note, newest first: what to undo before. */
  private laterChanges(paths: readonly string[], seq: number): UndoFacts {
    const found: string[] = [];
    for (const change of this.store.changes()) {
      if (change.seq <= seq || found.length >= 10) break;
      if (change.outcome === "not_applied" || !pathsOf(change).some((path) => paths.includes(path))) continue;
      // A change that also touched a closed folder is not told: undoing it would be refused too.
      if (pathsOf(change).some((path) => this.recorder.isDenied(path))) continue;
      const run = change.runId === null ? undefined : this.store.getRun(change.runId);
      const reference = run ? RUN_PREFIXES[run.kind] + run.runId : change.changeRef ?? change.tool;
      if (!found.includes(reference) && !this.undoneBy(reference)) found.push(reference);
    }
    return found.length ? { laterChanges: found } : {};
  }

  private granted(status: unknown, grant: Grant, change: StoredChange): void {
    // The change kept the vault it was made in, as its own operation family names it.
    const sealed = capability(status, change.kind === "other" ? "edit" : change.kind);
    if (sealed?.bindingFingerprint !== change.binding) refuse("undo_not_recorded", {}, "This change was made in another vault. Open that vault in Obsidian.");
    const needed = capability(status, grant);
    if (needed?.supported !== true) refuse("undo_bridge_update_required", {}, "This Atomic Write Bridge cannot do this. Ask the person to update it in Obsidian.");
    if (needed.enabled !== true) refusePermission(grant);
    if (config.mcpWriteMode === "readonly") refusePermission("server");
  }

  /**
   * Moves first, newest first; then each remaining note gets the oldest text kept in the group. A note seen by a move
   * is judged by the rule of links, the others must be exactly as their change left them.
   */
  private async steps(changes: readonly StoredChange[], status: unknown, warnings: UndoWarning[]): Promise<Step[]> {
    const steps: Step[] = [], last = Math.max(...changes.map((change) => change.seq));
    const moves = changes.filter((change) => change.kind === "move").reverse();
    const texts = new Map<string, Step>(), created: string[] = [], names = new NamesTaken();
    // A note the group had already moved has its first text under its first name.
    const movedHere = (path: string, change: StoredChange) => moves.some((move) => move.newPath === path && move.seq < change.seq);
    for (const change of changes) if (change.kind === "move")
      for (const operationId of [...this.runner.earlierAttempts(change), change.operationId]) for (const image of this.store.imagePaths(operationId)) {
        if (this.recorder.isDenied(image.path)) refuse("undo_not_recorded");
        if (!texts.has(image.path) && !movedHere(image.path, change)) texts.set(image.path, { type: "restore_text", path: image.path, operationId });
      }

    for (const [index, change] of moves.entries()) {
      this.granted(status, "move", change);
      const from = change.newPath!, to = change.path!;
      const maskedSha256 = await this.runner.sealMove(from);
      if (maskedSha256 === undefined) refuse("undo_note_missing", this.laterChanges([from], last));
      const taken = await this.engine.read(to);
      // A path still held by a note that goes back before this one is free by then: only the folder is checked now.
      const held = moves.slice(0, index).some((earlier) => noteNameFoldKey(earlier.newPath!) === noteNameFoldKey(to));
      if (taken && !held) refuse("undo_path_taken", { path: to });
      const kept = this.store.imageText(change.operationId, to);
      if (this.runner.redoesCutMove(change)) warnings.push({ code: "links_repaired_not_exact" });
      if (kept === undefined) warnings.push({ code: "links_repaired_not_exact" });
      else if (maskedLinksSha256(withoutDates(kept, change.dateKeys)) !== maskedSha256!.split(" ")[0]) {
        const repaired = await this.runner.headerRepaired(kept, from, change.dateKeys, moves.map((move) => ({ from: move.newPath!, to: move.path! })));
        if (repaired !== "exact") warnings.push({ code: repaired ? "links_repaired_not_exact" : "content_changed_since_move", paths: [from] });
      }
      created.push(...await this.engine.createdFolders(change.changeRef!));
      const { paths: affects, others: sameName } = await this.checkMove(from, to, held, names);
      steps.push({ type: "move", from, to, maskedSha256: maskedSha256!, affects, ...(sameName.length ? { others: sameName } : {}) });
    }
    // Given back although they do not cite the moved note: the move had written them again because of its name.
    // After a cut move it says nothing: a note whose link was not repaired does not cite it either.
    if (moves.length && moves.every((move) => move.outcome === "committed")) {
      const planned = steps.flatMap((step) => step.type === "move" ? [step] : []);
      const cited = new Set(planned.flatMap(({ from, to, affects, others }) => [from, to, ...(affects ?? []).filter((path) => !others?.includes(path))]));
      const others = unique([...planned.flatMap((step) => step.others ?? []), ...[...texts.keys()].filter((path) => !cited.has(path))]);
      if (others.length) planned[0].others = others;
    }
    // Read before only when Obsidian was closed during the move: nothing else leaves a note empty.
    const empty: string[] = [];
    for (const change of moves) if (change.outcome !== "committed") for (const { path: kept } of this.store.imagePaths(change.operationId)) {
      const path = moves.find((move) => move.path === kept)?.newPath ?? kept, now = await this.engine.read(path);
      if (now && this.runner.leftEmpty(now.content, this.store.imageText(change.operationId, kept) ?? "", path, change)) empty.push(path);
    }
    if (empty.length) warnings.push({ code: "empty_notes_get_text_back", paths: unique(empty) });
    if (created.length) warnings.push({ code: "created_folders_stay", paths: unique(created) });
    if (moves.length) { this.granted(status, "edit", { ...moves[0], kind: "move" }); steps.push(...texts.values()); }

    for (const change of [...changes].reverse()) {
      const path = change.path!, missing = this.unavailable(change) as UndoReasonCode | undefined;
      // A move of the group kept an older text of this note, under its name of that time.
      const covered = texts.has(path) || movedHere(path, change);
      if (change.kind === "move" || (change.kind === "edit" && covered)) continue;
      if (missing) refuse(missing);
      // The cut move had left this note empty, and the undo gave its text back: it is not emptied again.
      if (change.kind === "edit" && moves.length && this.runner.redoesCutMove(change) && isBlank(this.store.imageText(change.operationId, path) ?? "")) continue;
      const now = await this.engine.read(path);
      if (change.kind === "delete") {
        this.granted(status, "create", change);
        if (capability(status, "create")?.restore !== true) refuse("undo_bridge_update_required");
        if (now) refuse("undo_path_taken", { path });
        assertNoTemplateCodeCopied(this.store.imageText(change.operationId, path) ?? "");
        await this.checkRecreate(path);
        steps.push({ type: "recreate", path, operationId: change.operationId });
        warnings.push({ code: "file_dates_not_restored", paths: [path] }, { code: "copy_stays_in_trash", paths: [path] });
        continue;
      }
      this.granted(status, change.kind === "create" ? "delete" : "edit", change);
      if (!now) refuse("undo_note_missing", this.laterChanges([path], last));
      if (!unchangedSince(now!.content, change)) refuse("undo_note_changed", this.laterChanges([path], last));
      if (change.kind === "create") {
        const { backlinks } = await this.checkTrash(path);
        if (backlinks.length) warnings.push({ code: "incoming_links_will_break", paths: backlinks.filter((item) => !this.recorder.isDenied(item)) });
        warnings.push({ code: "copy_stays_in_trash", paths: [path] });
        steps.push({ type: "trash", path, operationId: change.operationId });
      } else steps.push({ type: "restore_text", path, operationId: change.operationId });
    }
    return steps;
  }

  /** Every file Obsidian would touch for this move. A closed one among them refuses the undo, without its name. */
  private async checkMove(from: string, to: string, held: boolean, names: NamesTaken): Promise<{ paths: string[]; others: string[] }> {
    try { return await askForHeldPath(held, to, (free) => this.engine.checkMove(from, free, to, names)); }
    catch (error) {
      if (reasonOf(error) === "note_name_case_collision") refuse("undo_path_taken", { path: to });
      // The path itself was read free just before: what is left is its folder.
      if (reasonOf(error) === "move_destination_not_free") refuse("undo_folder_missing", { folder: to.split("/").slice(0, -1).join("/") });
      return this.bridgeRefusal(error, "move");
    }
  }
  private async checkTrash(path: string): Promise<{ backlinks: string[] }> {
    try { return await this.engine.checkTrash(path); }
    catch (error) { return this.bridgeRefusal(error, "delete"); }
  }
  private async checkRecreate(path: string): Promise<void> {
    try { await this.engine.checkRecreate(path); }
    catch (error) {
      if (reasonOf(error) === "note_create_parent_missing") refuse("undo_folder_missing", { folder: path.split("/").slice(0, -1).join("/") });
      if (reasonOf(error) === "note_name_case_collision" || reasonOf(error) === "note_create_target_exists") refuse("undo_path_taken", { path });
      this.bridgeRefusal(error, "create");
    }
  }
  private bridgeRefusal(error: unknown, grant: Grant): never {
    const reason = reasonOf(error);
    if (isServerModeRefusal(reason)) refusePermission("server");
    if (isWriteSwitchRefusalCode(reason) || reason === "note_delete_disabled") refusePermission(grant);
    throw error;
  }
}
