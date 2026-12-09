import path from "node:path";
import { McpError } from "../../types-global/errors.js";
import { config } from "../../config/index.js";
import { admitApplication, APPLY_IN_PROGRESS_MESSAGE, APPLY_IN_PROGRESS_RETRY, serializedApply, type HeadlessMarkdownPlanner } from "./headlessMarkdownPlanner.js";
import { abandonTrialPublicationIfKept, confirmTrialPublication, saveJournalPlanId } from "./publicationJournalTrial.js";
import { refuseAttempt, SAVE_JOURNAL_PREPARED_COPY } from "./headlessNoteCreateApply.js";
import { CHANGED_AFTER_EXCHANGE, DISPLACED_VERSION_KEPT, DISPLACED_VERSION_ON_DISK, EFFECT_UNPROVEN, STAGE_UNIDENTIFIED_KEPT } from "./filesystemWriteEffect.js";
import { stagingNameOf } from "./headlessReplacePublication.js";
import type { FilesystemWriteCommand, FilesystemWriteResult } from "./headlessWriteAuthority.js";
import {
  attemptKey, ObsidianNoteReplaceConcurrencyError, type ObsidianNoteReplaceJournal, type ObsidianNoteReplacePlan,
} from "./obsidianNoteReplaceJournal.js";

/* Published replacement of an existing note without Obsidian (note-replace, off by default). The worker
 * refuses before any effect unless the Linux exchange, a fresh Sync receipt and the save journal are there;
 * the save journal keeps both versions first. Only a verified effect confirmed by the save journal commits. */

export const HEADLESS_NOTE_REPLACE_PROOF = "headless-note-replace";
const SYNC_RUNNING_RETRY = "headless_markdown_sync_running_retry";
/** Status or recover found that an interrupted replacement never started: the plan is applicable again. */
const NOT_STARTED_RETRY = "publication_not_started_retry";
const SEAL_CONFLICTS = new Set(["headless_markdown_seal_seal", "headless_markdown_seal_basis", "headless_markdown_seal_dates",
  "headless_operation_file_changed"]);

/** This runtime is alive while it records an answer: its lease is renewed first, so that synchronous work after the
 * worker's answer (save journal, worker journal) cannot let the execution sweep erase that answer. */
function orReload(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan, work: () => ObsidianNoteReplacePlan) {
  try { journal.renewExecutionLease(); } catch { /* The sweep may then leave the plan unknown, never committed. */ }
  try { return work(); } catch (error) {
    if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
    return journal.get(plan.operationId) ?? plan;
  }
}

function move(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan,
  next: "planned" | "conflict" | "rejected" | "outcome_unknown", reason?: string) {
  if (plan.status === next && plan.failure === reason) return plan;
  return orReload(journal, plan, () => journal.transition(plan.operationId, [plan.status], next, reason,
    plan.status === "applying" ? plan.executionOwner?.attemptId : undefined));
}

/** A verified effect commits only once the save journal confirms it; otherwise the plan stays unknown, and the
 * journal keeps its exact bytes as a publication to verify. */
async function confirm(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan) {
  const confirmation = await confirmTrialPublication(plan);
  if (!confirmation.confirmed) {
    const kept = confirmation.kept;
    return orReload(journal, plan, () => journal.transition(plan.operationId, [plan.status], "outcome_unknown",
      "save_journal_publication_pending", plan.status === "applying" ? plan.executionOwner?.attemptId : undefined,
      kept && { kind: SAVE_JOURNAL_PREPARED_COPY, digest: kept.sha256,
        details: { planId: kept.planId, size: kept.size, preparedAt: kept.preparedAt, state: kept.state, copy: kept.copy } }));
  }
  return orReload(journal, plan, () => journal.commitAfterVerifiedProof(plan.operationId, ["applying", "outcome_unknown"],
    { kind: HEADLESS_NOTE_REPLACE_PROOF, digest: plan.afterSha256,
      details: { saveJournalPlanId: confirmation.kept?.planId ?? null, saveJournalSha256: confirmation.kept?.sha256 ?? null } }));
}

function record(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan, result: FilesystemWriteResult) {
  if (result.phase === "committed") return confirm(journal, plan);
  if (result.phase === "conflict") return move(journal, plan, "conflict", result.reason ?? "aborted_external_change");
  // Abandoned (a stop before the exchange, settled by recovery): the note keeps the version it had.
  if (!abandonTrialPublicationIfKept(plan)) return move(journal, plan, "outcome_unknown", "save_journal_publication_pending");
  return move(journal, plan, "rejected", result.reason ?? "publication_not_started");
}

/** Apply one sealed replacement. A refusal before the effect leaves the note untouched. The applies of one plan are
 * serialized in this runtime, and admitted across runtimes by the plan journal's attempt checks (admitApplication). */
export async function applyHeadlessNoteReplace(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner,
  plan: ObsidianNoteReplacePlan): Promise<ObsidianNoteReplacePlan> {
  return serializedApply(journal, plan.operationId, async () => {
    plan = journal.get(plan.operationId) ?? plan;
    if (plan.status !== "planned") {
      // A stop before the effect (worker reservation still planned) gives the same plan back to apply.
      plan = await reconcileHeadlessNoteReplace(journal, planner, plan);
      if (plan.status !== "planned") return plan;
    }
    if (!config.headlessCreateSaveJournalDirectory) return refuseAttempt(journal, plan, "rejected", "save_journal_required");
    return applyReplacement(journal, planner, plan);
  });
}

async function applyReplacement(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner,
  plan: ObsidianNoteReplacePlan): Promise<ObsidianNoteReplacePlan> {
  // The bytes to publish are recorded on the plan (date values set by the attempt that publishes) before the worker's
  // row exists, so status, recover and the commit reason on them, even after a stop before the effect.
  const admission = await admitApplication<Extract<FilesystemWriteCommand, { kind: "replace" }>>(journal, planner, plan.operationId, {
    async command(candidate) {
      const admitted = await planner.replacementCommand(candidate);
      return "refusal" in admitted ? { refusal: "headless_markdown_seal_" + admitted.refusal } : { value: admitted.command };
    },
    classify: reason => SEAL_CONFLICTS.has(reason) ? "conflict" : "rejected",
    // The worker's row exists (planned) before the plan says applying: from then on a missing row is a lost journal,
    // never a proof that no effect started.
    beforeAdmission(_candidate, command) { planner.reserveReplacement(command); return undefined; },
    // Another apply took the plan first. The row reserved for this attempt is closed if the plan no longer holds the
    // attempt (it was retired meanwhile): no apply admits it any more. Otherwise an apply admitted this same attempt.
    async lostAdmission(candidate) {
      const now = journal.get(candidate.operationId);
      if (now && attemptKey(now) !== attemptKey(candidate)) { try { await planner.closeAttempt(candidate); } catch { /* the worker's recovery settles it */ } }
    },
    marks: () => ({ saveJournalPrepared: true }),
  });
  if ("answer" in admission) return admission.answer;
  const applying = admission.admitted;
  const admitted = { command: admission.value };
  try {
    return await record(journal, applying, await planner.replaceNote(admitted.command));
  } catch (error) {
    // An answer other than a stopped worker, while the reservation is still planned, is a refusal before any effect.
    let noEffect = error instanceof McpError && error.details?.mutationMayHaveApplied === false;
    if (!noEffect && error instanceof McpError && error.details?.reasonCode !== "headless_vault_lock_worker_stopped") {
      try { noEffect = planner.replacementRow(applying)?.phase === "planned"; } catch { noEffect = false; }
    }
    if (!noEffect || !(error instanceof McpError)) {
      // A worker that stopped without answering may have reached any step: only recover settles it.
      return move(journal, applying, "outcome_unknown", "publication_unverified");
    }
    const reason = typeof error.details?.reasonCode === "string" && /^[a-z][a-z0-9_]{0,95}$/u.test(error.details.reasonCode)
      ? error.details.reasonCode : "publication_not_started";
    if (reason === SYNC_RUNNING_RETRY) {
      const planned = move(journal, applying, "planned");
      return { ...planned, failure: SYNC_RUNNING_RETRY };
    }
    // Refused before any effect: a receipt the save journal may have kept is settled, never left to verify.
    abandonTrialPublicationIfKept(applying); // none was kept, or the journal cannot open: no receipt
    return move(journal, applying, SEAL_CONFLICTS.has(reason) ? "conflict" : "rejected", reason);
  }
}

/** Recover, a governed write (status only reads): the worker's recovery settles an interrupted replacement now, under
 * the vault lock and with the save journal, as at activation. It never writes the note again. */
export async function recoverHeadlessNoteReplace(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner,
  plan: ObsidianNoteReplacePlan): Promise<ObsidianNoteReplacePlan> {
  plan = await reconcileHeadlessNoteReplace(journal, planner, plan);
  if (plan.status !== "applying" && plan.status !== "outcome_unknown") return plan;
  try { await planner.recoverReplacements(); } catch { return plan; }
  return reconcileHeadlessNoteReplace(journal, planner, plan);
}

/** Status: settle an applying or interrupted replacement from the worker's journal, never by writing again.
 * The effect itself is settled by the worker's recovery: at activation, or by recover. */
export async function reconcileHeadlessNoteReplace(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner,
  plan: ObsidianNoteReplacePlan): Promise<ObsidianNoteReplacePlan> {
  if (plan.status !== "applying" && plan.status !== "outcome_unknown") return plan;
  let row;
  try { row = planner.replacementRow(plan); } catch { return plan; }
  if (row?.phase === "committed" || row?.phase === "conflict" || row?.phase === "abandoned") {
    return record(journal, plan, { operationId: row.id, phase: row.phase, ...(row.reason ? { reason: row.reason } : {}) });
  }
  // No effect started (a planned reservation): an interrupted plan can be applied again. A missing row is a lost journal.
  if (plan.status === "outcome_unknown" && row?.phase === "planned") {
    const planned = move(journal, plan, "planned");
    // This receipt only: the interrupted attempt never started, and the next apply dates the plan at its own time.
    return planned.status === "planned" ? { ...planned, failure: NOT_STARTED_RETRY } : planned;
  }
  return plan;
}

const MESSAGES: Record<string, string> = {
  [APPLY_IN_PROGRESS_RETRY]: APPLY_IN_PROGRESS_MESSAGE,
  [SYNC_RUNNING_RETRY]: "Sync was running, so the note was not changed. The plan stays valid: send the same apply again in a moment.",
  [NOT_STARTED_RETRY]: "The interrupted replacement never started: its worker had not begun the exchange, so the note was not changed. The plan is applicable again (status planned): send the same apply to publish it; its date values will be those of that apply.",
  save_journal_required: "This replacement needs the save journal (OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR) to keep both versions first. The note was not changed.",
  save_journal_prepare_refused: "The save journal could not keep both versions of the note (absent, full, misplaced, closed for maintenance or another generation), so the note was not changed.",
  headless_atomic_exchange_unavailable: "This server cannot atomically exchange an existing note (Linux renameat2 is required), so the note was not changed.",
  headless_before_image_capacity: "The note exceeds the 2 MiB recovery limit, so it was not changed.",
  headless_replace_vault_unmarked: "Note replacements are published only in a test vault whose root holds .optimike-headless-test-vault with that vault's own identity, so the note was not changed.",
  [DISPLACED_VERSION_KEPT]: "Another version of the note was saved while it was being replaced, so the operation is not committed. That version is kept, exactly, in the save journal and in keptFile next to the note. Check the note and that file before any other change.",
  [DISPLACED_VERSION_ON_DISK]: "Another version of the note was saved while it was being replaced, so the operation is not committed. The save journal could not keep that version: its only copy is keptFile next to the note. Check the note and that file before any other change, and do not remove it.",
  publication_unverified: "The replacement was interrupted and may have changed the note. Status only reads it. obsidian_note_replace_recover settles it with the same planRef and idempotencyKey, from the worker's journal and the save journal, without writing the note again; a server publishes that tool only while note replacements are enabled on it.",
  [CHANGED_AFTER_EXCHANGE]: "The replacement was published, then the note changed again before it was settled, so the operation is not committed. The note holds the later version; the replaced version stays restorable in the save journal. Nothing was written again.",
  [EFFECT_UNPROVEN]: "The replacement was interrupted around its exchange and nothing proves whether it changed the note. Nothing was written again. Compare the note with the versions the save journal keeps before any other change.",
  [STAGE_UNIDENTIFIED_KEPT]: "The replacement stopped before its exchange, so this plan did not change the note. keptFile, next to the note, holds bytes that are not part of the sealed replacement: they may be another version of the note. That file is kept and was offered to the save journal. Check it before any other change, and do not remove it unchecked.",
  save_journal_publication_pending: "The save journal could not confirm this replacement: another version may have replaced the note before confirmation. Nothing was written again. The exact bytes stay in the save journal, which lists the plan as a publication to verify.",
};

/** Public refusal of a headless replacement receipt, if any. */
const KEPT = new Set([DISPLACED_VERSION_KEPT, DISPLACED_VERSION_ON_DISK, STAGE_UNIDENTIFIED_KEPT]);
/** The only conflicts decided with a proof that this plan never changed the note: a seal refused before the worker's
 * row left `planned`, or a change found before the exchange (no durable staged mark). Every other conflict keeps the
 * mutation uncertain. A rejection is only ever recorded with such a proof. */
const NO_EFFECT_CONFLICTS = new Set([...SEAL_CONFLICTS, "aborted_external_change", STAGE_UNIDENTIFIED_KEPT]);

export function headlessNoteReplaceRefusal(plan: Pick<ObsidianNoteReplacePlan, "headlessMarkdown" | "status" | "failure" | "path" | "operationId" | "headlessDates">) {
  if (plan.headlessMarkdown?.family !== "note-replace" || !plan.failure) return undefined;
  const failure = /^[a-z][a-z0-9_]{0,95}$/u.test(plan.failure) ? plan.failure : "publication_unverified";
  if (plan.status === "planned") {
    return failure === SYNC_RUNNING_RETRY || failure === NOT_STARTED_RETRY || failure === APPLY_IN_PROGRESS_RETRY ? { reasonCode: failure, message: MESSAGES[failure]!, mutationMayHaveApplied: false, retryable: true } : undefined;
  }
  if (plan.status === "outcome_unknown") {
    return { reasonCode: failure, message: MESSAGES[failure] ?? MESSAGES.publication_unverified!, mutationMayHaveApplied: true, retryable: true };
  }
  if (plan.status !== "conflict" && plan.status !== "rejected") return undefined;
  const mutationMayHaveApplied = plan.status === "conflict" && !NO_EFFECT_CONFLICTS.has(failure);
  // The file kept next to the note, named from the plan: the worker's images that named it are erased at settlement.
  const keptFile = KEPT.has(failure) ? path.posix.join(path.posix.dirname(plan.path), stagingNameOf(saveJournalPlanId(plan))) : undefined;
  return { reasonCode: failure, mutationMayHaveApplied,
    message: MESSAGES[failure] ?? (mutationMayHaveApplied
      ? "The replacement is not committed and may have changed the note. Nothing was written again. Compare the note with the versions the save journal keeps."
      : "The sealed replacement was not published. This plan did not change the note."), ...(keptFile ? { keptFile } : {}) };
}
